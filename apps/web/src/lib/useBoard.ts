import { useCallback, useEffect, useRef, useState } from "react";
import { dequeue, enqueue, readQueue } from "./queue.js";
import { connect, type Connection } from "./realtime.js";
import {
  reduce,
  type BoardState,
  type Meta,
  type MutationBody,
  type MutationEnvelope,
  type MutationRecord,
} from "@pergola/shared";

/**
 * Everything the board needs to stay in sync.
 *
 * The rule that keeps this small: the live connection writes to state, it never
 * triggers a refetch. A card moving on someone else's screen costs zero
 * round-trips on yours. And the same `reduce()` from @pergola/shared serves the
 * optimistic path and the live path, so if it is right once it is right twice.
 */
/** Whether a mutation is a fresh change, an undo, or a redo. */
type Origin = "do" | "undo" | "redo";

export function useBoard(boardId: string | null, meId: string | null) {
  const [state, setState] = useState<BoardState | null>(null);
  const [live, setLive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(0);

  // Inverses of our own writes, newest last. Undo pops one and submits it as a
  // fresh mutation — so undo is replicated, undoable, and visible to everyone.
  const undoStack = useRef<MutationBody[]>([]);
  /*
   * Redo is the other half of the same stack.
   *
   * Undoing sends the inverse as an ordinary mutation, so the server hands back
   * an inverse of that — which is the original change. Putting it here rather
   * than back on the undo stack is the whole difference between undo/redo and
   * an undo button that flips back and forth. A fresh change clears it: once
   * history diverges there is nothing coherent left to redo.
   */
  const redoStack = useRef<MutationBody[]>([]);
  // Read inside the frame handler without making it a dependency.
  const seqRef = useRef(0);
  const conn = useRef<Connection | null>(null);
  /** The board on screen now, for answers that arrive after moving to another. */
  const showing = useRef(boardId);
  showing.current = boardId;
  /** Boards whose offline queue is being replayed right now. */
  const draining = useRef(new Set<string>());

  const load = useCallback(async () => {
    if (!boardId) return;
    const r = await fetch(`/api/boards/${boardId}`);
    if (showing.current !== boardId) return;
    if (!r.ok) {
      setError("That board could not be loaded.");
      return;
    }
    const snapshot = (await r.json()) as BoardState;
    if (showing.current !== boardId) return;
    seqRef.current = snapshot.seq;
    setState(snapshot);
  }, [boardId]);

  useEffect(() => {
    setState(null);
    undoStack.current = [];
    redoStack.current = [];
    void load();
  }, [load]);

  // ---- live: subscribe from the snapshot cursor, then stay caught up ----
  useEffect(() => {
    if (!boardId || !state) return;
    /*
     * Which transport this is — a socket, a stream or a question asked on a
     * timer — depends on where the instance is deployed, and is entirely
     * lib/realtime.ts's problem. From here it is one thing: frames arrive, and
     * reconnecting resumes from the cursor, so the catch-up path and the
     * steady-state path are the same code.
     */
    const opened = connect(boardId, {
      cursor: () => seqRef.current,
      onLive: (ok) => {
        setLive(ok);
        // Every time we hear from the server, not only when the light changes:
        // a write that failed on its own leaves the connection looking fine.
        if (ok) void drain();
      },
      onFrame: (frame) => {
        if (frame.type !== "delta") return;
        applyDelta(frame.mutations);
      },
    });
    conn.current = opened;
    return () => {
      setLive(false);
      conn.current = null;
      opened.close();
    };
    // Only re-run when the board changes, not on every state update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardId, state !== null]);

  const applyDelta = useCallback((records: MutationRecord[]) => {
    setState((prev) => {
      if (!prev) return prev;
      let next = prev;
      for (const rec of records) {
        if (rec.seq <= next.seq) continue;
        // reduce() is idempotent per mutation, so our own echo is a no-op — and
        // where it is not (comments), the server's meta overwrites our guess.
        const meta: Meta = { actorId: rec.actorId, at: rec.createdAt };
        next = { ...reduce(next, rec.body, meta), seq: rec.seq };
      }
      seqRef.current = next.seq;
      return next;
    });
  }, []);

  /**
   * Take in the server's record of our own change.
   *
   * The cursor says "I have seen everything up to here", so it may only step
   * over our record when nothing sits in between. If someone else got a change
   * in first, moving past ours would skip theirs for good — it stays put, and
   * the catch-up brings both, in order. Applying ours twice is harmless.
   *
   * It asks even without a gap, because a rule may have answered this change
   * with more of its own, already in the log by the time we hear back.
   *
   * A card made on top of changes we had not seen is the one case a replay
   * cannot settle: we numbered it without counting theirs, and the log does not
   * carry numbers. The board does, so read it again.
   */
  const confirm = useCallback((rec: MutationRecord) => {
    if (rec.boardId !== showing.current) return;
    const behind = rec.seq > seqRef.current + 1;
    setState((prev) => {
      if (!prev || rec.boardId !== prev.id || rec.seq <= prev.seq) return prev;
      const next = reduce(prev, rec.body, { actorId: rec.actorId, at: rec.createdAt });
      const seq = rec.seq === prev.seq + 1 ? rec.seq : prev.seq;
      seqRef.current = seq;
      return { ...next, seq };
    });
    if (behind && rec.body.kind === "card.create") void load();
    else conn.current?.catchUp();
  }, [load]);

  /**
   * Send one envelope.
   *
   * Two failures that look alike and must not be treated alike: the server
   * refusing the change (a 4xx — roll back and say why) and the network being
   * gone (fetch throws — keep the optimistic state and queue it). Conflating
   * them either loses work offline or hides real rejections.
   */
  const send = useCallback(
    async (
      envelope: MutationEnvelope,
      queued: boolean,
      origin: Origin = "do",
    ): Promise<"ok" | "refused" | "offline"> => {
      try {
        const r = await fetch("/api/mutations", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(envelope),
        });
        if (!r.ok) {
          const { message } = (await r.json().catch(() => ({}))) as { message?: string };
          setError(message ?? "That change could not be saved.");
          if (queued) dequeue(envelope.boardId, envelope.id);
          await load();
          return "refused";
        }
        const rec = (await r.json()) as MutationRecord;
        if (rec.inverse) {
          if (origin === "undo") redoStack.current.push(rec.inverse);
          else {
            undoStack.current.push(rec.inverse);
            if (origin === "do") redoStack.current = [];
          }
        }
        confirm(rec);
        if (queued) dequeue(envelope.boardId, envelope.id);
        return "ok";
      } catch {
        return "offline";
      }
    },
    [load, confirm],
  );

  /**
   * Apply locally first so the interaction lands at 0 ms, then confirm.
   *
   * On rejection we reload the snapshot rather than restoring a captured one:
   * other people's deltas may have arrived in between, and a captured snapshot
   * would silently throw those away.
   */
  const apply = useCallback(
    async (body: MutationBody, origin: Origin = "do") => {
      if (!boardId) return;
      // Optimistically we are the actor and the clock is local; the echo corrects
      // both. Keeping identity out of the mutation body means a client cannot
      // claim to be someone else.
      const optimistic: Meta = { actorId: meId, at: new Date().toISOString() };
      setState((prev) => (prev ? reduce(prev, body, optimistic) : prev));

      const envelope: MutationEnvelope = { id: crypto.randomUUID(), boardId, body };
      const outcome = await send(envelope, false, origin);
      if (outcome === "offline") {
        setPending(enqueue(boardId, envelope));
        setError("Offline — your change is saved here and will sync when the connection returns.");
      }
    },
    [boardId, meId, send],
  );

  /**
   * Replay whatever is waiting, oldest first.
   *
   * Order matters: a card created offline and then moved has to arrive in that
   * order. Idempotency by mutation id means a partial drain can simply be run
   * again rather than reconciled.
   */
  const drain = useCallback(async () => {
    // One at a time: two of these at once would send, and make undoable, twice.
    if (!boardId || draining.current.has(boardId)) return;
    const queued = readQueue(boardId);
    if (queued.length === 0) return;
    draining.current.add(boardId);
    try {
      for (const envelope of queued) {
        const outcome = await send(envelope, true);
        if (outcome === "offline") break; // still down; keep the rest for later
      }
    } finally {
      draining.current.delete(boardId);
    }
    setPending(readQueue(boardId).length);
  }, [boardId, send]);

  // Drain on load and when the browser says so. The connection does the rest.
  useEffect(() => {
    if (!boardId) return;
    setPending(readQueue(boardId).length);
    void drain();
    const onOnline = () => void drain();
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [boardId, drain]);

  /**
   * Take in a change the server made on our behalf.
   *
   * An upload is the case: the file goes up as a form, and the server appends
   * the attachment to the log itself and hands the record back. It is our own
   * change, so it lands here exactly as a confirmed mutation would — applied,
   * undoable, and a no-op when the live connection echoes it a moment later.
   */
  const ingest = useCallback(
    (rec: MutationRecord) => {
      if (rec.inverse) {
        undoStack.current.push(rec.inverse);
        redoStack.current = [];
      }
      confirm(rec);
    },
    [confirm],
  );

  const undo = useCallback(() => {
    const inverse = undoStack.current.pop();
    if (inverse) void apply(inverse, "undo");
  }, [apply]);

  const redo = useCallback(() => {
    const again = redoStack.current.pop();
    if (again) void apply(again, "redo");
  }, [apply]);

  // Undo and redo are first-class, so they get the shortcuts people know.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement &&
        (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT");
      if (typing) return;
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z") return;
      e.preventDefault();
      // Shift+⌘Z is redo everywhere that has both, so it is redo here too.
      if (e.shiftKey) redo();
      else undo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo]);

  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), 5000);
    return () => clearTimeout(t);
  }, [error]);

  return {
    state,
    live,
    /** Re-read the snapshot from scratch. */
    refresh: load,
    /** Apply a mutation the server already committed for us, such as an upload. */
    ingest,
    /** Mutations written while offline, waiting to sync. */
    pending,
    error,
    apply,
    undo,
    redo,
    canUndo: undoStack.current.length > 0,
    canRedo: redoStack.current.length > 0,
    dismissError: () => setError(null),
    /** Local-only reorder while a drag is in flight; committed once on drop. */
    setState,
  };
}
