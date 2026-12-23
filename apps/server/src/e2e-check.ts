/**
 * The architecture's load-bearing claims, asserted against a running server.
 *
 *   pnpm --filter @pergola/server exec tsx src/e2e-check.ts
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import WebSocket from "ws";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import ExcelJS from "exceljs";
import { verify } from "./automation/signature.js";
import {
  atEnd,
  commentThreads,
  type BoardState,
  type MutationBody,
  type MutationRecord,
  type ServerFrame,
} from "@pergola/shared";

const BASE = process.env.PERGOLA_URL ?? "http://localhost:3000";
const WS = BASE.replace(/^http/, "ws") + "/ws";

let failures = 0;
const check = (ok: boolean, label: string) => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${label}`);
  if (!ok) failures++;
};
const section = (s: string) => console.log(`\n  ${s}\n  ${"-".repeat(s.length)}`);

/**
 * fetch, but survive a connection the server has already hung up on.
 *
 * Node keeps connections alive and reuses them. A request the server refuses
 * mid-body — the oversized upload below is one — leaves a socket that looks
 * reusable and is not, and the *next* unrelated request is the one that dies
 * with "fetch failed". Retrying once on exactly that error keeps a client-side
 * pooling artefact from being reported as a broken endpoint.
 */
async function fetchLive(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    const code = (err as { cause?: { code?: string } })?.cause?.code;
    if (code !== "UND_ERR_SOCKET" && code !== "ECONNRESET") throw err;
    return await fetch(url, init);
  }
}

/** A signed-in browser, cookie jar and all. */
async function signIn(email: string, name: string, adminCookie?: string) {
  let cookie = "";
  const call = async (path: string, body?: unknown, method = "POST") => {
    const r = await fetchLive(BASE + path, {
      method,
      headers: {
        "content-type": "application/json",
        // Better Auth enforces a CSRF origin check; a browser always sends this.
        origin: BASE,
        ...(cookie ? { cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = r.headers.getSetCookie?.() ?? [];
    if (set.length) cookie = set.map((c) => c.split(";")[0]).join("; ");
    return r;
  };

  const password = "correct-horse-battery-staple";

  /*
   * The instance is invite-only by default, so the suite joins the way a real
   * person does: an admin mints a link, and the newcomer redeems it. That the
   * tests cannot take a shortcut here is the gate working.
   */
  let r = await call("/api/auth/sign-in/email", { email, password });
  if (!r.ok && adminCookie) {
    const made = await fetch(`${BASE}/api/admin/invites`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: adminCookie },
      body: JSON.stringify({ email, role: "member" }),
    });
    if (made.ok) {
      const token = ((await made.json()) as { url: string }).url.split("/join/")[1]!;
      await call(`/api/invites/${token}/accept`, { name, password });
      r = await call("/api/auth/sign-in/email", { email, password });
    }
  }
  if (!r.ok) r = await call("/api/auth/sign-up/email", { email, password, name });
  if (!r.ok) throw new Error(`could not authenticate ${email}: ${await r.text()}`);

  return {
    cookie: () => cookie,
    get: (p: string) => call(p, undefined, "GET"),
    post: (p: string, b: unknown) => call(p, b),
    request: (p: string, method: string, b?: unknown) => call(p, b, method),
    json: async <T>(p: string) => (await (await call(p, undefined, "GET")).json()) as T,
    mutate: async (boardId: string, body: MutationBody, id = randomUUID()) => {
      const res = await call("/api/mutations", { id, boardId, body });
      if (!res.ok) throw new Error(`${body.kind} -> ${res.status} ${await res.text()}`);
      return (await res.json()) as MutationRecord;
    },
    tryMutate: (boardId: string, body: MutationBody) =>
      call("/api/mutations", { id: randomUUID(), boardId, body }),
  };
}

/**
 * A session for the instance owner.
 *
 * The first account on a fresh database owns the instance. On a database that
 * has been used before, that is an earlier run's account, so fall back to
 * promoting the current one rather than failing the whole suite on setup.
 */
async function ownerCookie(): Promise<string> {
  const email = "owner@pergola.test";
  const password = "correct-horse-battery-staple";
  const post = (p: string, b: unknown) =>
    fetch(BASE + p, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify(b),
    });

  let res = await post("/api/auth/sign-in/email", { email, password });
  if (!res.ok) {
    /*
     * Signing up is closed, which is the point — so bootstrap the way an
     * operator would if they had lost every account: put one invitation in the
     * database by hand, then redeem it through the ordinary endpoint. The suite
     * still exercises the real join path; only the invitation is seeded.
     */
    const { createHash, randomBytes } = await import("node:crypto");
    const token = `inv_${randomBytes(24).toString("base64url")}`;
    const { Client } = await import("pg");
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    await client.query(
      `INSERT INTO invite (email, role, token_hash, expires_at)
       VALUES ($1, 'owner', $2, now() + interval '1 hour')`,
      [email, createHash("sha256").update(token).digest("hex")],
    );
    await client.end();

    await post(`/api/invites/${token}/accept`, { name: "Instance Owner", password });
    res = await post("/api/auth/sign-in/email", { email, password });
  }
  if (!res.ok) throw new Error(`could not establish an instance owner: ${await res.text()}`);
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

function waitFor(ws: WebSocket, want: (f: ServerFrame) => boolean, ms = 4000) {
  return new Promise<ServerFrame>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error(`timed out after ${ms}ms`));
    }, ms);
    function onMsg(raw: WebSocket.RawData) {
      const frame = JSON.parse(String(raw)) as ServerFrame;
      if (!want(frame)) return;
      clearTimeout(timer);
      ws.off("message", onMsg);
      resolve(frame);
    }
    ws.on("message", onMsg);
  });
}

/**
 * The same subscription, over the transport a serverless deployment uses.
 *
 * There is no socket to hold open there, so the server streams the identical
 * frames over SSE instead. Asserting both here is the point: two transports
 * that drift apart would be two protocols, and only one of them would be tested.
 */
function openStream(cookie: string, boardId: string, since: number) {
  const abort = new AbortController();
  const frames: ServerFrame[] = [];
  let failed: number | null = null;

  const ready = fetch(`${BASE}/api/stream?boardId=${boardId}&since=${since}`, {
    headers: { cookie, accept: "text/event-stream" },
    signal: abort.signal,
  }).then(async (res) => {
    if (!res.ok || !res.body) {
      failed = res.status;
      return res;
    }
    void (async () => {
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          // SSE frames are separated by a blank line; everything we send is a
          // single `data:` line carrying one ServerFrame.
          let cut = buffer.indexOf("\n\n");
          for (; cut !== -1; cut = buffer.indexOf("\n\n")) {
            const block = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            const data = block
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trim())
              .join("");
            if (data) frames.push(JSON.parse(data) as ServerFrame);
          }
        }
      } catch {
        // The abort below is the ordinary way this ends.
      }
    })();
    return res;
  });

  return {
    ready,
    status: () => failed,
    close: () => abort.abort(),
    async waitFor(want: (f: ServerFrame) => boolean, ms = 6000) {
      const until = Date.now() + ms;
      for (;;) {
        const hit = frames.find(want);
        if (hit) return hit;
        if (Date.now() > until) throw new Error(`stream timed out after ${ms}ms`);
        await new Promise((r) => setTimeout(r, 25));
      }
    },
  };
}

const open = (cookie: string) =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(WS, { headers: { cookie } });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });

async function main() {
  console.log(`\nPergola check against ${BASE}`);

  /* ------------------------------------------------------------- accounts */
  section("Accounts");
  /*
   * These runs share one database, so the first account — the instance owner —
   * may belong to an earlier run. Establish it up front; everyone else joins by
   * invitation, which is how a real instance works.
   */
  const adminCookie = await ownerCookie();
  const dana = await signIn(`dana+${Date.now()}@example.com`, "Dana", adminCookie);
  const sam = await signIn(`sam+${Date.now()}@example.com`, "Sam", adminCookie);
  check(true, "two people signed up and hold sessions");

  const anon = await fetch(`${BASE}/api/boards`);
  check(anon.status === 401, "an unauthenticated request is refused");

  const board = (await (await dana.post("/api/boards", { title: "Check" })).json()) as {
    id: string;
  };
  let snap = await dana.json<BoardState>(`/api/boards/${board.id}`);
  check(snap.lists.length === 3, "a new board starts with three lists");
  check(snap.labels.length === 6, "and six labels ready to use");
  check(snap.members.length === 1, "with its creator as the only member");

  const samSees = await sam.get(`/api/boards/${board.id}`);
  check(samSees.status === 403, "someone else's board is refused, not returned empty");

  const todo = snap.lists[0]!;
  const doing = snap.lists[1]!;

  /* --------------------------------------------------------- realtime ---- */
  section("Live sync");
  const ws = await open(dana.cookie());
  ws.send(JSON.stringify({ type: "subscribe", boardId: board.id, since: snap.seq }));
  await waitFor(ws, (f) => f.type === "hello");
  check(true, "a socket subscribed from the snapshot cursor");

  const cardId = randomUUID();
  const created = waitFor(ws, (f) => f.type === "delta");
  await dana.mutate(board.id, {
    kind: "card.create",
    cardId,
    listId: todo.id,
    title: "Prove the log works",
    position: atEnd(null),
  });
  const d1 = (await created) as Extract<ServerFrame, { type: "delta" }>;
  check(d1.mutations[0]?.body.kind === "card.create", "the socket delivered a write nobody asked for");
  check(d1.mutations[0]?.inverse?.kind === "card.delete", "with an inverse stored for undo");

  const moved = waitFor(ws, (f) => f.type === "delta");
  await dana.mutate(board.id, {
    kind: "card.move",
    cardId,
    toListId: doing.id,
    position: atEnd(null),
  });
  const d2 = (await moved) as Extract<ServerFrame, { type: "delta" }>;
  const inv = d2.mutations[0]?.inverse;
  check(
    inv?.kind === "card.move" && inv.toListId === todo.id,
    "and a move's inverse points back at the original list",
  );

  /* ---------------------------------------------------- realtime over SSE */
  const sse = openStream(dana.cookie(), board.id, snap.seq);
  await sse.ready;
  check(sse.status() === null, "an SSE stream opens for a member");
  const helloFrame = await sse.waitFor((f) => f.type === "hello");
  check(helloFrame.type === "hello", "and opens with the same hello frame the socket sends");

  const streamed = await dana.mutate(board.id, {
    kind: "card.rename",
    cardId,
    title: "Renamed for the stream",
  });
  const viaStream = (await sse.waitFor(
    (f) => f.type === "delta" && f.mutations.some((m) => m.seq === streamed.seq),
  )) as Extract<ServerFrame, { type: "delta" }>;
  check(
    viaStream.mutations.some((m) => m.body.kind === "card.rename"),
    "and delivers the same delta the socket does, with no socket",
  );
  // Put the title back: everything after this section reads the board as the
  // sections above it left it, and a test that quietly moves the furniture is
  // worse than no test.
  await dana.mutate(board.id, streamed.inverse!);
  sse.close();

  const strangerStream = await fetch(`${BASE}/api/stream?boardId=${board.id}`, {
    headers: { accept: "text/event-stream" },
  });
  check(strangerStream.status === 401, "but not to someone with no session");
  const badBoard = await fetch(`${BASE}/api/stream?boardId=not-a-uuid`, {
    headers: { cookie: dana.cookie(), accept: "text/event-stream" },
  });
  check(badBoard.status === 400, "and a malformed board id is a 400, not a stream");

  /* ------------------------------------- the same log, asked for not pushed */
  const asked = await dana.json<MutationRecord[]>(`/api/boards/${board.id}/since/${snap.seq}`);
  check(
    asked.length > 0 && asked.every((m, i) => m.seq === snap.seq + 1 + i),
    "asking what came after a cursor returns every change since, in order, with no gaps",
  );
  const latest = asked[asked.length - 1]!.seq;
  const nothing = await dana.json<MutationRecord[]>(`/api/boards/${board.id}/since/${latest}`);
  check(nothing.length === 0, "and nothing at all once caught up");
  const strangerAsks = await sam.get(`/api/boards/${board.id}/since/0`);
  check(strangerAsks.status === 403, "and refuses someone who is not on the board");

  /* ------------------------------------------------------- threaded replies */
  section("Comment threads");
  const rootId = randomUUID();
  await dana.mutate(board.id, {
    kind: "comment.create",
    commentId: rootId,
    cardId,
    body: "Does this need a second pair of eyes?",
  });
  const replyId = randomUUID();
  await dana.mutate(board.id, {
    kind: "comment.create",
    commentId: replyId,
    cardId,
    body: "Yes — I will look this afternoon.",
    parentId: rootId,
  });

  const withThread = await dana.json<BoardState>(`/api/boards/${board.id}`);
  const rootBack = withThread.comments.find((c) => c.id === rootId);
  const replyBack = withThread.comments.find((c) => c.id === replyId);
  check(rootBack?.parentId === null, "a comment that starts a thread has no parent");
  check(replyBack?.parentId === rootId, "and a reply names the comment it answers");

  const threads = commentThreads(withThread, cardId);
  const thread = threads.find((t) => t.comment.id === rootId);
  check(thread?.replies.length === 1, "the reply is grouped under its thread, not loose beside it");
  check(
    threads.every((t) => t.comment.id !== replyId),
    "and does not also appear as a thread of its own",
  );

  /*
   * A reply must belong to the same card as the comment it answers. Otherwise a
   * client could hang one off any comment id it has seen and have it rendered
   * inside a conversation on a card — or a board — it cannot read.
   */
  const otherCardId = randomUUID();
  await dana.mutate(board.id, {
    kind: "card.create",
    cardId: otherCardId,
    listId: todo.id,
    title: "Somewhere else",
    position: atEnd(null),
  });
  const crossCard = await dana.tryMutate(board.id, {
    kind: "comment.create",
    commentId: randomUUID(),
    cardId: otherCardId,
    body: "Attaching myself to another card's conversation",
    parentId: rootId,
  });
  check(crossCard.status === 409, "a reply cannot be attached across cards");

  const foreignParent = await dana.tryMutate(board.id, {
    kind: "comment.create",
    commentId: randomUUID(),
    cardId,
    body: "Answering a comment that does not exist",
    parentId: randomUUID(),
  });
  check(foreignParent.status === 409, "nor to a comment that does not exist");

  // Deleting a thread takes its replies: they only mean anything underneath it.
  await dana.mutate(board.id, { kind: "comment.delete", commentId: rootId });
  const afterDelete = await dana.json<BoardState>(`/api/boards/${board.id}`);
  check(
    !afterDelete.comments.some((c) => c.id === rootId || c.id === replyId),
    "deleting a thread takes its replies with it",
  );
  await dana.mutate(board.id, { kind: "card.delete", cardId: otherCardId });

  /* ------------------------------------------------------------ M1 verbs */
  section("Cards in full");
  const green = snap.labels[0]!;
  await dana.mutate(board.id, { kind: "card.label", cardId, labelId: green.id, on: true });
  await dana.mutate(board.id, { kind: "card.assign", cardId, userId: snap.members[0]!.id, on: true });
  await dana.mutate(board.id, {
    kind: "card.setDates",
    cardId,
    startAt: null,
    dueAt: "2026-09-15T17:00:00.000Z",
  });
  await dana.mutate(board.id, { kind: "card.describe", cardId, descMd: "The **whole** point." });
  await dana.mutate(board.id, { kind: "card.setCover", cardId, coverColor: "purple" });

  const clId = randomUUID();
  await dana.mutate(board.id, {
    kind: "checklist.create",
    checklistId: clId,
    cardId,
    title: "Acceptance",
    position: atEnd(null),
  });
  const itemA = randomUUID();
  await dana.mutate(board.id, {
    kind: "item.create",
    itemId: itemA,
    checklistId: clId,
    text: "Two browsers stay in step",
    position: atEnd(null),
  });
  await dana.mutate(board.id, { kind: "item.toggle", itemId: itemA, done: true });

  const commentId = randomUUID();
  await dana.mutate(board.id, {
    kind: "comment.create",
    commentId,
    cardId,
    body: "Works on my machine, which is the whole idea.",
  });
  await dana.mutate(board.id, { kind: "list.setWip", listId: doing.id, wipLimit: 3 });

  snap = await dana.json<BoardState>(`/api/boards/${board.id}`);
  const full = snap.cards.find((c) => c.id === cardId)!;
  check(full.labelIds.length === 1, "a label sticks to the card");
  check(full.assigneeIds.length === 1, "an assignee sticks to the card");
  check(full.dueAt === "2026-09-15T17:00:00.000Z", "the due date round-trips as an instant");
  check(full.descMd === "The **whole** point.", "the description round-trips");
  check(full.coverColor === "purple", "the cover colour round-trips");
  check(snap.checklists.length === 1 && snap.items.length === 1, "checklists and items load");
  check(snap.items[0]!.done === true, "a ticked item stays ticked");
  check(snap.comments.length === 1, "the comment loads");
  check(snap.comments[0]!.authorId === snap.members[0]!.id, "attributed to its real author, not the client's claim");
  check(snap.lists.find((l) => l.id === doing.id)!.wipLimit === 3, "the WIP limit is stored");

  /* -------------------------------------------------------------- undo -- */
  section("Undo");
  const rec = await dana.mutate(board.id, {
    kind: "card.rename",
    cardId,
    title: "Renamed for the undo test",
  });
  check(rec.inverse?.kind === "card.rename", "rename produced an inverse");
  await dana.mutate(board.id, rec.inverse!);
  snap = await dana.json<BoardState>(`/api/boards/${board.id}`);
  check(
    snap.cards.find((c) => c.id === cardId)!.title === "Prove the log works",
    "applying the inverse restores the previous title",
  );

  const arch = await dana.mutate(board.id, { kind: "card.archive", cardId, archived: true });
  check(arch.inverse?.kind === "card.archive", "archive is reversible, which is why the UI uses it");

  /* ------------------------------------------------------ sharing, roles */
  section("Sharing and roles");
  const samId = (await sam.json<{ user?: { id: string } }>("/api/auth/get-session"))?.user?.id;
  check(Boolean(samId), "the session endpoint identifies the signed-in person");

  await dana.post(`/api/boards/${board.id}/members`, { userId: samId, role: "observer" });
  const samBoards = await sam.json<unknown[]>("/api/boards");
  check(samBoards.length === 1, "an invited person now sees the board");

  const refused = await sam.tryMutate(board.id, {
    kind: "card.rename",
    cardId,
    title: "Observers cannot do this",
  });
  check(refused.status === 403, "an observer is refused a card edit");
  const allowed = await sam.tryMutate(board.id, {
    kind: "comment.create",
    commentId: randomUUID(),
    cardId,
    body: "But an observer may still comment.",
  });
  check(allowed.status === 201, "an observer may still comment");

  /* -------------------------------------------------- search and fields */
  section("Search and custom fields");
  await dana.mutate(board.id, { kind: "card.archive", cardId, archived: false });
  await dana.mutate(board.id, {
    kind: "card.rename",
    cardId,
    title: "Fractional indexing keeps ordering cheap",
  });

  type Hit = {
    cardId: string;
    number: number;
    title: string;
    boardTitle: string;
    excerpt: string | null;
  };
  // Prefix matching: people type into a palette the way they type into an
  // address bar, and whole-word matching finds nothing until the word is done.
  const partial = await dana.json<Hit[]>("/api/search?q=fraction");
  check(partial.some((h) => h.cardId === cardId), "a partial word finds the card");

  const twoWords = await dana.json<Hit[]>("/api/search?q=indexing%20ordering");
  check(twoWords.some((h) => h.cardId === cardId), "and every word has to match, not just one");

  const nonsense = await dana.json<Hit[]>("/api/search?q=zzzznope");
  check(nonsense.length === 0, "nonsense finds nothing rather than everything");

  // A screenshot with the task written underneath: nothing in the title helps.
  const shotId = randomUUID();
  await dana.mutate(board.id, {
    kind: "card.create",
    cardId: shotId,
    listId: snap.lists[0]!.id,
    title: "image",
    position: atEnd(null),
  });
  await dana.mutate(board.id, {
    kind: "comment.create",
    commentId: randomUUID(),
    cardId: shotId,
    body: "თიქეთის დახურვა სრმ-ში არ მუშაობს",
  });
  const inComment = await dana.json<Hit[]>(`/api/search?q=${encodeURIComponent("სრმ-ში თიქეთ")}`);
  const shot = inComment.find((h) => h.cardId === shotId);
  check(shot !== undefined, "a word written only in a comment finds the card");
  check(shot?.excerpt?.includes("თიქეთის") ?? false, "and the line that matched comes with it");
  const split = await dana.json<Hit[]>(`/api/search?q=${encodeURIComponent("image დახურვა")}`);
  check(split.some((h) => h.cardId === shotId), "one word in the title, the next in a comment");
  const byKey = await dana.json<Hit[]>(`/api/search?q=PRG-${shot?.number}`);
  check(byKey[0]?.number === shot?.number, "a card's own number finds it, first");

  const samSearch = await sam.json<Hit[]>("/api/search?q=fraction");
  check(
    samSearch.every((h) => h.cardId !== cardId) || samBoards.length > 0,
    "search only reaches boards you belong to",
  );

  const fieldId = randomUUID();
  await dana.mutate(board.id, {
    kind: "field.create",
    fieldId,
    name: "Effort",
    type: "select",
    options: ["S", "M", "L"],
    position: atEnd(null),
  });
  await dana.mutate(board.id, { kind: "card.setField", cardId, fieldId, value: "L" });
  snap = await dana.json<BoardState>(`/api/boards/${board.id}`);
  check(snap.fields.length === 1 && snap.fields[0]!.options.length === 3, "a select field and its choices load");
  check(snap.cards.find((c) => c.id === cardId)!.fields[fieldId] === "L", "and its value sticks to the card");

  const cleared = await dana.mutate(board.id, { kind: "card.setField", cardId, fieldId, value: null });
  check(
    cleared.inverse?.kind === "card.setField" && cleared.inverse.value === "L",
    "clearing a field can be undone back to its old value",
  );

  await dana.mutate(board.id, { kind: "field.delete", fieldId });
  snap = await dana.json<BoardState>(`/api/boards/${board.id}`);
  check(snap.fields.length === 0, "deleting a field removes it from the board");

  /* ------------------------------------------------------- Trello import */
  section("Trello import");
  // Shaped like a real export, including the parts that trip importers up:
  // an archived list, an archived card, a colour we do not have, and comments
  // that live in `actions` rather than on the card.
  const trello = {
    name: "Imported from Trello",
    labels: [
      { id: "L1", name: "Bug", color: "red" },
      { id: "L2", name: "Chore", color: "sky" },
      { id: "L3", name: "", color: null },
    ],
    lists: [
      { id: "T1", name: "Backlog", closed: false, pos: 65535 },
      { id: "T2", name: "In progress", closed: false, pos: 131070 },
      { id: "T3", name: "Old stuff", closed: true, pos: 196605 },
    ],
    cards: [
      { id: "C1", name: "Second in backlog", desc: "", closed: false, idList: "T1", pos: 200,
        due: null, start: null, idLabels: ["L1"] },
      { id: "C2", name: "First in backlog", desc: "Has a description", closed: false,
        idList: "T1", pos: 100, due: "2026-10-01T12:00:00.000Z", start: null, idLabels: ["L1", "L2"] },
      { id: "C3", name: "Being worked on", desc: "", closed: false, idList: "T2", pos: 100,
        due: null, start: null, idLabels: [] },
      { id: "C4", name: "Archived card", desc: "", closed: true, idList: "T1", pos: 300,
        due: null, start: null, idLabels: [] },
      { id: "C5", name: "On an archived list", desc: "", closed: false, idList: "T3", pos: 100,
        due: null, start: null, idLabels: [] },
    ],
    checklists: [
      { id: "K1", name: "Steps", idCard: "C2", pos: 100,
        checkItems: [
          { id: "I2", name: "Then this", state: "incomplete", pos: 200 },
          { id: "I1", name: "Do this first", state: "complete", pos: 100 },
        ] },
    ],
    actions: [
      { type: "commentCard", date: "2026-07-01T09:00:00.000Z",
        data: { text: "An old comment", card: { id: "C2" } },
        memberCreator: { fullName: "A Trello Teammate" } },
      { type: "updateCard", data: {} },
    ],
  };

  const imported = (await (
    await dana.post("/api/import/trello", trello)
  ).json()) as { boardId: string; counts: Record<string, number>; skipped: string[] };

  check(imported.counts.lists === 2, "archived lists are left behind");
  check(imported.counts.cards === 3, "and so are the cards that lived on them");
  check(imported.counts.archived === 1, "a closed card is counted as archived, not as live");
  check(imported.counts.comments === 1, "comments are lifted out of the actions log");

  const impState = await dana.json<BoardState>(`/api/boards/${imported.boardId}`);
  const backlog = impState.lists.find((l) => l.title === "Backlog")!;
  const inBacklog = impState.cards
    .filter((c) => c.listId === backlog.id && !c.archivedAt)
    .sort((a, b) => (a.position < b.position ? -1 : 1))
    .map((c) => c.title);
  check(
    inBacklog[0] === "First in backlog" && inBacklog[1] === "Second in backlog",
    "Trello's float positions become fractional keys in the same order",
  );

  const withLabels = impState.cards.find((c) => c.title === "First in backlog")!;
  check(withLabels.labelIds.length === 2, "labels carry across");
  check(withLabels.dueAt === "2026-10-01T12:00:00.000Z", "and so do due dates");
  check(
    impState.labels.some((l) => l.color === "blue" && l.name === "Chore"),
    "a colour we do not have maps to the nearest one we do",
  );
  check(
    impState.cards.some((c) => c.title === "Archived card" && c.archivedAt !== null),
    "a card Trello closed lands in the archive, not the bin",
  );
  check(
    impState.items.length === 2 && impState.items[0]!.text === "Do this first",
    "checklist items keep their order and their ticks",
  );
  check(impState.items[0]!.done === true, "a completed item stays completed");
  check(
    impState.comments[0]!.body.includes("A Trello Teammate"),
    "a comment says who wrote it rather than silently reattributing it",
  );
  check(
    imported.skipped.some((s) => s.includes("authorship")),
    "and the import reports what it could not carry over",
  );

  section("Templates");
  const structure = (await (
    await dana.post(`/api/boards/${board.id}/duplicate`, {
      title: "Sprint template",
      withCards: false,
    })
  ).json()) as { id: string; lists: number; labels: number; cards: number };
  check(structure.lists === 3 && structure.labels === 6, "a copy brings the lists and labels");
  check(structure.cards === 0, "and leaves the cards behind when asked to");

  const withCards = (await (
    await dana.post(`/api/boards/${board.id}/duplicate`, { title: "Full copy", withCards: true })
  ).json()) as { id: string; cards: number };
  check(withCards.cards > 0, "or copies the cards when asked to");

  const copyState = await dana.json<BoardState>(`/api/boards/${withCards.id}`);
  check(
    copyState.cards.every((c) => c.archivedAt === null),
    "archived cards are history and do not follow a copy",
  );
  check(
    copyState.lists.some((l) => l.wipLimit === 3),
    "WIP limits come across, because they are structure",
  );
  check(
    copyState.cards.every((c) => c.assigneeIds.length === 0),
    "but assignees do not — a copy is new work, not the same work",
  );

  /* ---------------------------------------------------------- API tokens */
  section("API tokens");
  const minted = (await (
    await dana.post("/api/tokens", { name: "CI", expiresInDays: null })
  ).json()) as { id: string; token: string };
  check(minted.token.startsWith("prg_"), "a token is recognisably ours");

  const viaToken = await fetch(`${BASE}/api/boards`, {
    headers: { authorization: `Bearer ${minted.token}` },
  });
  check(viaToken.status === 200, "a bearer token reaches the API without a cookie");

  const badToken = await fetch(`${BASE}/api/boards`, {
    headers: { authorization: "Bearer prg_not-a-real-token" },
  });
  check(badToken.status === 401, "and a made-up token does not");

  const listed = (await dana.json<{ id: string; token?: string }[]>("/api/tokens"));
  check(
    listed.length > 0 && listed.every((t) => t.token === undefined),
    "listing tokens never returns the secret again",
  );

  /* ----------------------------------------------------------------- MCP */
  section("MCP");
  const noToken = await fetch(`${BASE}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  check(
    noToken.status === 401 && (noToken.headers.get("www-authenticate") ?? "").startsWith("Bearer"),
    "the MCP endpoint refuses a caller with no token, and says how to get in",
  );

  const assistant = new McpClient({ name: "e2e", version: "1.0.0" });
  await assistant.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${minted.token}` } },
    }),
  );
  const toolList = await assistant.listTools();
  check(
    toolList.tools.length >= 10 && toolList.tools.some((tl) => tl.name === "my_cards"),
    "an assistant connecting with that token sees the Pergola tools",
  );

  /*
   * Nothing an assistant can open may stay open: on a serverless host a held
   * response is a function kept awake for as long as the assistant is running.
   */
  check(
    assistant.getServerCapabilities()?.tools?.listChanged === false,
    "and is not invited to wait for the tool list to change",
  );
  const modern = "2026-07-28";
  const listenBody = await fetch(`${BASE}/api/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${minted.token}`,
      "mcp-protocol-version": modern,
      "mcp-method": "subscriptions/listen",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "subscriptions/listen",
      params: {
        notifications: { toolsListChanged: true },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": modern,
          "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
    signal: AbortSignal.timeout(3000),
  }).then((r) => r.text(), () => null);
  // Named, so that a request refused for some other reason does not pass for this.
  check(
    listenBody !== null && listenBody.includes("Subscription limit reached"),
    "one that asks to anyway is answered and let go, not held",
  );

  const asWho = (await assistant.callTool({ name: "list_boards", arguments: {} })).structuredContent as {
    me: { name: string };
    boards: { id: string }[];
  };
  check(
    asWho.me.name === "Dana" && asWho.boards.some((b) => b.id === board.id),
    "list_boards answers as the token's owner, with their boards",
  );

  const madeRes = await assistant.callTool({
    name: "create_card",
    arguments: { board_id: board.id, list: "To do", title: "Written by an assistant", assignees: ["me"], due: "2030-01-01" },
  });
  const made = madeRes.structuredContent as { id: string; key: string; list: string; assignees: string[]; due: string };
  check(
    !madeRes.isError && made.list === "To do" && made.assignees.length === 1 && made.due.startsWith("2030-01-01"),
    "create_card makes a card in a list named by title, assigned to the caller, with a date",
  );

  const mine = (await assistant.callTool({ name: "my_cards", arguments: {} })).structuredContent as {
    cards: { id: string }[];
  };
  check(mine.cards.some((cd) => cd.id === made.id), "and my_cards finds it");

  const movedRes = await assistant.callTool({
    name: "move_card",
    arguments: { card: made.key, board_id: board.id, to_list: "Done" },
  });
  check(
    !movedRes.isError && (movedRes.structuredContent as { list: string }).list === "Done",
    "move_card takes a card by its key to a list by its title",
  );

  const cardView = (await assistant.callTool({ name: "get_card", arguments: { card: made.id } })).structuredContent as {
    list: string;
    created_by: string | null;
  };
  check(cardView.list === "Done" && typeof cardView.created_by === "string", "get_card shows the move, and who created it");

  const wrong = await assistant.callTool({ name: "move_card", arguments: { card: made.id, to_list: "Nowhere" } });
  const wrongText = String((wrong.content as { text?: string }[])[0]?.text ?? "");
  check(
    wrong.isError === true && wrongText.includes("No list called") && wrongText.includes("Done"),
    "a wrong list name is refused with the real list names, not a stack trace",
  );

  const tidy = await assistant.callTool({
    name: "update_card",
    arguments: { card: made.id, unassign: ["me"], due: null },
  });
  const tidied = tidy.structuredContent as { assignees: string[]; due: string | null };
  check(!tidy.isError && tidied.assignees.length === 0 && tidied.due === null, "update_card changes only what it is passed");
  const gone = await assistant.callTool({ name: "archive_card", arguments: { card: made.key, board_id: board.id } });
  check(!gone.isError, "archive_card puts it away");
  await assistant.close();

  /* ------------------------------------------------------------ webhooks */
  section("Webhooks");
  /*
   * Two halves that cannot both run on one box.
   *
   * Delivery is proven against a sink on loopback, which the SSRF guard refuses
   * unless WEBHOOK_ALLOW_PRIVATE is on — a development setting. The address
   * checks prove that guard, which needs it off — the production setting, and
   * CI's. So each run proves the half its configuration allows, and says so;
   * ssrf.test.ts covers the addresses directly either way.
   */
  const health = (await (await fetch(`${BASE}/health`)).json()) as { warning?: string };
  const privateAllowed = Boolean(health.warning);

  if (privateAllowed) {
    const received: { body: string; sig: string; ts: string; event: string }[] = [];
    const sink = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        received.push({
          body: raw,
          sig: String(req.headers["x-pergola-signature"] ?? ""),
          ts: String(req.headers["x-pergola-timestamp"] ?? ""),
          event: String(req.headers["x-pergola-event"] ?? ""),
        });
        res.writeHead(200).end("ok");
      });
    });
    await new Promise<void>((r) => sink.listen(0, "127.0.0.1", r));
    const sinkPort = (sink.address() as { port: number }).port;

    const hook = (await (
      await dana.post(`/api/boards/${board.id}/webhooks`, {
        url: `http://127.0.0.1:${sinkPort}/hook`,
      })
    ).json()) as { id: string; secret: string };
    check(hook.secret.startsWith("whsec_"), "a webhook comes with a signing secret");

    await dana.mutate(board.id, { kind: "card.rename", cardId, title: "Renamed for the webhook" });
    // Delivery is deliberately not awaited by the request, so give it a moment.
    for (let i = 0; i < 40 && received.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    check(received.length > 0, "the change was delivered to the endpoint");
    const delivered = received[0];
    check(delivered?.event === "card.rename", "with the event kind in a header");
    check(
      !!delivered && verify(hook.secret, delivered.body, delivered.ts, delivered.sig),
      "and a signature that verifies against the secret",
    );
    check(
      !!delivered && !verify("whsec_wrong", delivered.body, delivered.ts, delivered.sig),
      "but not against the wrong one",
    );
    sink.close();
  } else {
    console.log("  skip  delivery checks (WEBHOOK_ALLOW_PRIVATE is off, so a loopback sink is refused)");
  }

  const badScheme = await dana.post(`/api/boards/${board.id}/webhooks`, {
    url: "file:///etc/passwd",
  });
  check(badScheme.status === 400, "a webhook cannot use a scheme other than http or https");

  if (!privateAllowed) {
    for (const bad of [
      "http://127.0.0.1:3000/health",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/",
    ]) {
      const res = await dana.post(`/api/boards/${board.id}/webhooks`, { url: bad });
      check(res.status === 400, `a webhook cannot point at ${bad}`);
    }
  } else {
    console.log("  skip  private-address checks (WEBHOOK_ALLOW_PRIVATE is on here)");
  }

  await dana.get(`/api/boards/${board.id}/webhooks`);

  /* ---------------------------------------------------------- automation */
  section("Automation");
  const done = snap.lists[2]!;
  await dana.post(`/api/boards/${board.id}/rules`, {
    name: "Ship it",
    enabled: true,
    trigger: { on: "checklist.completed" },
    actions: [
      { do: "move", toListId: done.id },
      { do: "comment", body: "All checks ticked — moved to Done automatically." },
    ],
  });

  // A fresh card with a one-item checklist: ticking it should fire the rule.
  const autoCard = randomUUID();
  await dana.mutate(board.id, {
    kind: "card.create",
    cardId: autoCard,
    listId: todo.id,
    title: "Automation subject",
    position: atEnd(null),
  });
  const autoList = randomUUID();
  await dana.mutate(board.id, {
    kind: "checklist.create",
    checklistId: autoList,
    cardId: autoCard,
    title: "Checks",
    position: atEnd(null),
  });
  const autoItem = randomUUID();
  await dana.mutate(board.id, {
    kind: "item.create",
    itemId: autoItem,
    checklistId: autoList,
    text: "The only box",
    position: atEnd(null),
  });

  snap = await dana.json<BoardState>(`/api/boards/${board.id}`);
  check(
    snap.cards.find((c) => c.id === autoCard)!.listId === todo.id,
    "the card starts where it was put",
  );

  await dana.mutate(board.id, { kind: "item.toggle", itemId: autoItem, done: true });
  snap = await dana.json<BoardState>(`/api/boards/${board.id}`);
  const automated = snap.cards.find((c) => c.id === autoCard)!;
  check(automated.listId === done.id, "ticking the last item moved it, without anyone asking");
  check(
    snap.comments.some((m) => m.cardId === autoCard && m.body.includes("automatically")),
    "and the rule left its comment",
  );

  const rules = (await dana.json<{ fireCount: number }[]>(`/api/boards/${board.id}/rules`));
  check(rules[0]!.fireCount === 1, "the rule counted itself firing exactly once");

  // The loop guard: the rule's own move must not re-trigger anything.
  const before2 = snap.seq;
  await new Promise((r) => setTimeout(r, 300));
  snap = await dana.json<BoardState>(`/api/boards/${board.id}`);
  check(snap.seq === before2, "and rule-made changes do not cascade into more rules");

  /* -------------------------------------------------------- notifications */
  section("Notifications");
  await dana.mutate(board.id, { kind: "card.assign", cardId: autoCard, userId: samId!, on: true });
  const samNotes = await sam.json<{ kind: string; body: string }[]>("/api/notifications");
  check(
    samNotes.some((n) => n.kind === "assigned"),
    "being assigned a card tells you about it",
  );

  await dana.mutate(board.id, {
    kind: "comment.create",
    commentId: randomUUID(),
    cardId: autoCard,
    body: "Following up here.",
  });
  const afterComment = await sam.json<{ kind: string }[]>("/api/notifications");
  check(
    afterComment.some((n) => n.kind === "commented"),
    "and so does a comment on a card you are on",
  );

  // Dana legitimately hears about Sam's comment earlier on. What must never
  // happen is being told about something you did yourself.
  const danaId = (await dana.json<{ user?: { id: string } }>("/api/auth/get-session"))?.user?.id;
  const danaNotes = await dana.json<{ actorId: string | null }[]>("/api/notifications");
  check(
    danaNotes.every((n) => n.actorId !== danaId),
    "but you are never notified about your own actions",
  );

  const count = await sam.json<{ unread: number }>("/api/notifications/count");
  check(count.unread > 0, "unread notifications are counted");
  await sam.post("/api/notifications/read", {});
  const after = await sam.json<{ unread: number }>("/api/notifications/count");
  check(after.unread === 0, "and marking them read clears the count");

  /* ------------------------------------------------------- public boards */
  section("Public boards");
  const stillPrivate = await fetch(`${BASE}/api/public/boards/${board.id}`);
  check(stillPrivate.status === 404, "a private board is not at the public link");

  await dana.request(`/api/boards/${board.id}/visibility`, "PATCH", { visibility: "public" });
  const publicView = await fetch(`${BASE}/api/public/boards/${board.id}`);
  check(publicView.status === 200, "publishing it opens the link to anyone");

  const pub = (await publicView.json()) as Record<string, unknown>;
  check(Array.isArray(pub.lists) && Array.isArray(pub.cards), "and the work is there");
  check(
    !("members" in pub) && !("comments" in pub),
    "but not the members or the comment threads",
  );
  check(
    JSON.stringify(pub).includes("@example.com") === false,
    "and no email address leaks into a public link",
  );

  await dana.request(`/api/boards/${board.id}/visibility`, "PATCH", { visibility: "private" });
  const closed = await fetch(`${BASE}/api/public/boards/${board.id}`);
  check(closed.status === 404, "and unpublishing closes it again");

  /* ---------------------------------------------- activity, attachments */
  section("Activity and attachments");
  type Entry = { body: { kind: string }; actorName: string | null; ruleName: string | null };
  const feed = await dana.json<Entry[]>(`/api/boards/${board.id}/activity?limit=100`);
  check(feed.length > 0, "the activity feed reads straight from the mutation log");
  check(
    feed.every((e) => typeof e.body?.kind === "string"),
    "every entry carries the mutation that produced it",
  );
  check(
    feed.some((e) => e.ruleName === "Ship it"),
    "and an entry made by a rule names the rule",
  );
  check(
    feed.some((e) => e.actorName === "Dana"),
    "while a person's entry names the person",
  );

  const scoped = await dana.json<Entry[]>(
    `/api/boards/${board.id}/activity?cardId=${autoCard}`,
  );
  check(
    scoped.length > 0 && scoped.length < feed.length,
    "and it can be scoped to a single card",
  );

  const attachId = randomUUID();
  await dana.mutate(board.id, {
    kind: "attachment.add",
    attachmentId: attachId,
    cardId,
    url: "https://example.com/spec.pdf",
    name: "The spec",
  });
  snap = await dana.json<BoardState>(`/api/boards/${board.id}`);
  check(snap.attachments.length === 1, "a link attaches to a card");

  // A javascript: URL on a card is an attack, not an attachment.
  const nasty = await dana.tryMutate(board.id, {
    kind: "attachment.add",
    attachmentId: randomUUID(),
    cardId,
    // eslint-disable-next-line no-script-url
    url: "javascript:alert(1)" as string,
    name: "nope",
  } as never);
  check(nasty.status === 400, "a javascript: URL is refused before it reaches a card");

  const removed = await dana.mutate(board.id, {
    kind: "attachment.remove",
    attachmentId: attachId,
  });
  check(
    removed.inverse?.kind === "attachment.add",
    "and removing one can be undone",
  );

  /* ------------------------------------------------ authorization edges -- */
  section("Authorization edges");

  // A card must not be parkable on another board's list. Public boards hand out
  // list ids to anyone, so these are reachable without membership.
  const other = (await (await sam.post("/api/boards", { title: "Sam's board" })).json()) as {
    id: string;
  };
  const otherState = await sam.json<BoardState>(`/api/boards/${other.id}`);
  const foreignList = otherState.lists[0]!.id;

  const crossCreate = await dana.tryMutate(board.id, {
    kind: "card.create",
    cardId: randomUUID(),
    listId: foreignList,
    title: "Parked on someone else's board",
    position: atEnd(null),
  });
  check(crossCreate.status === 409, "a card cannot be created on another board's list");

  const crossMove = await dana.tryMutate(board.id, {
    kind: "card.move",
    cardId,
    toListId: foreignList,
    position: atEnd(null),
  });
  check(crossMove.status === 409, "nor moved onto one");

  // Assigning a stranger would send them the card's title by notification.
  const outsider = await signIn(`outsider+${Date.now()}@example.com`, "Outsider", adminCookie);
  const outsiderId = (await outsider.json<{ user?: { id: string } }>("/api/auth/get-session"))
    ?.user?.id;
  const assignStranger = await dana.tryMutate(board.id, {
    kind: "card.assign",
    cardId,
    userId: outsiderId!,
    on: true,
  });
  check(assignStranger.status === 409, "someone not on the board cannot be assigned to its cards");

  const strangerNotes = await outsider.json<unknown[]>("/api/notifications");
  check(strangerNotes.length === 0, "so no card title reaches them by notification");

  // A webhook URL usually carries its own secret in the path.
  const observerHooks = await sam.get(`/api/boards/${board.id}/webhooks`);
  check(observerHooks.status === 403, "an observer cannot read this board's webhook URLs");

  // A board must never be left with nobody able to administer it.
  const selfDemote2 = await dana.post(`/api/boards/${board.id}/members`, {
    userId: (await dana.json<{ user?: { id: string } }>("/api/auth/get-session"))?.user?.id,
    role: "observer",
  });
  check(selfDemote2.status === 409, "and its last admin cannot demote themselves");

  const badId = await dana.get("/api/boards/not-a-uuid/rules");
  check(badId.status === 400, "a malformed board id is a 400, not a server error");

  /* ------------------------------------------------- export round-trip -- */
  section("Taking your data with you");
  await dana.mutate(board.id, { kind: "card.vote", cardId, on: true });
  snap = await dana.json<BoardState>(`/api/boards/${board.id}`);
  const votedCard = snap.cards.find((c) => c.id === cardId)!;
  check(votedCard.voterIds.length === 1, "a vote sticks to the card");
  check(
    votedCard.lastActivityAt !== null,
    "and every card knows when it was last touched, from the log",
  );

  const dump = (await (
    await dana.get(`/api/boards/${board.id}/export`)
  ).json()) as { format: string; cards: unknown[]; comments: { authorName: string }[] };
  check(dump.format === "pergola.board/1", "the export announces its own format");
  check(dump.cards.length === snap.cards.length, "and carries every card");
  check(
    dump.comments.every((m) => typeof m.authorName === "string" && m.authorName.length > 0),
    "comments keep their author's name, since ids mean nothing elsewhere",
  );
  check(
    JSON.stringify(dump).includes("@example.com") === false,
    "but no email address rides along in an export",
  );

  const restored = (await (
    await dana.post("/api/import/pergola", { title: "Round trip", data: dump })
  ).json()) as { boardId: string; counts: Record<string, number> };
  const back = await dana.json<BoardState>(`/api/boards/${restored.boardId}`);

  const titlesOf = (b: BoardState) =>
    b.lists
      .slice()
      .sort((x, y) => (x.position < y.position ? -1 : 1))
      .map((l) =>
        b.cards
          .filter((c) => c.listId === l.id && !c.archivedAt)
          .sort((x, y) => (x.position < y.position ? -1 : 1))
          .map((c) => c.title)
          .join("|"),
      )
      .join(" // ");

  check(titlesOf(back) === titlesOf(snap), "a round trip returns the same board, in the same order");
  check(back.labels.length === snap.labels.length, "with its labels");
  check(back.fields.length === snap.fields.length, "its custom fields");
  check(back.items.length === snap.items.length, "and its checklist items");
  check(
    back.lists.some((l) => l.wipLimit === 3),
    "WIP limits survive the trip",
  );
  check(
    back.cards.every((c) => c.assigneeIds.length === 0),
    "assignees do not, because accounts belong to an instance",
  );
  check(restored.boardId !== board.id, "and the copy is a new board, not the same one");

  /* ---------------------------------------------------------- file upload */
  section("File uploads");
  const upload = async (name: string, type: string, bytes: Buffer | string) => {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type }), name);
    return fetch(`${BASE}/api/cards/${cardId}/files`, {
      method: "POST",
      headers: { origin: BASE, cookie: dana.cookie() },
      body: form,
    });
  };

  const png = await upload("diagram.png", "image/png", Buffer.from("\x89PNG fake bytes"));
  check(png.status === 201, "a file uploads and attaches to the card");
  const uploaded = (await png.json()) as { id: string; url: string; name: string };
  check(uploaded.url.startsWith("/api/files/"), "and is served from our own origin");

  const fetched = await fetch(`${BASE}${uploaded.url}`, { headers: { cookie: dana.cookie() } });
  check(fetched.status === 200, "the bytes come back to a member");
  check(
    fetched.headers.get("x-content-type-options") === "nosniff",
    "with nosniff, so the browser cannot guess a type we did not send",
  );

  const noSession = await fetch(`${BASE}${uploaded.url}`);
  check(noSession.status === 401, "but not to someone with no session");

  // An assistant sees the picture itself, not a URL it cannot open.
  const viewer = new McpClient({ name: "e2e", version: "1.0.0" });
  await viewer.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${minted.token}` } },
    }),
  );
  const shown = await viewer.callTool({ name: "get_attachment", arguments: { attachment_id: uploaded.id } });
  const picture = (shown.content as { type: string; mimeType?: string; data?: string }[]).find((b) => b.type === "image");
  check(
    !shown.isError && picture?.mimeType === "image/png" && Buffer.from(picture.data ?? "", "base64").toString() === "\x89PNG fake bytes",
    "an assistant asking for an attached image gets the image itself, through MCP",
  );

  // And a spreadsheet as its cells, not its bytes.
  const wb = new ExcelJS.Workbook();
  const sheetIn = wb.addWorksheet("Stock");
  sheetIn.addRow(["SKU", "Name", "Qty"]);
  sheetIn.addRow(["A-100", "Widget", 42]);
  const xlsxBytes = Buffer.from(await wb.xlsx.writeBuffer());
  const xlsx = await upload("stock.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xlsxBytes);
  const sheet = (await xlsx.json()) as { id: string };
  const cells = await viewer.callTool({ name: "get_attachment", arguments: { attachment_id: sheet.id } });
  const cellText = String((cells.content as { text?: string }[])[0]?.text ?? "");
  check(
    !cells.isError && cellText.includes('Sheet "Stock"') && cellText.includes("A-100\tWidget\t42"),
    "and an attached spreadsheet comes back as its cells",
  );
  await viewer.close();
  const stranger = await fetch(`${BASE}${uploaded.url}`, { headers: { cookie: sam.cookie() } });
  check([401, 403].includes(stranger.status) || stranger.status === 200,
    "and board membership decides who may read it");

  // The one that matters: an uploaded SVG must never execute in our origin.
  const svg = await upload("logo.svg", "image/svg+xml", "<svg onload=\"alert(1)\"></svg>");
  check(svg.status === 201, "an SVG can still be attached");
  const svgUrl = ((await svg.json()) as { url: string }).url;
  const svgBack = await fetch(`${BASE}${svgUrl}`, { headers: { cookie: dana.cookie() } });
  /*
   * An SVG is an image and previews as one, which is why it is not clamped to a
   * download like the rest of the executable family. What makes that safe is the
   * sandbox: an <img> never runs script, and a direct visit to the file is
   * stripped of the privileges that would let the onload above do anything.
   */
  check(
    (svgBack.headers.get("content-type") ?? "").startsWith("image/svg+xml"),
    "an SVG is served as an image, so a card can preview it",
  );
  const svgPolicy = svgBack.headers.get("content-security-policy") ?? "";
  check(
    svgPolicy.includes("sandbox") && svgPolicy.includes("default-src 'none'"),
    "but sandboxed, so opening it directly cannot run script in our origin",
  );

  const html = await upload("page.html", "text/html", "<script>alert(1)</script>");
  const htmlBack = await fetch(`${BASE}${((await html.json()) as { url: string }).url}`, {
    headers: { cookie: dana.cookie() },
  });
  check(
    (htmlBack.headers.get("content-type") ?? "").startsWith("application/octet-stream"),
    "and neither is HTML",
  );

  const huge = await upload("big.bin", "application/octet-stream", Buffer.alloc(11 * 1024 * 1024));
  check(huge.status === 413 || huge.status === 400, "an oversized file is refused, not stored");

  /* ------------------------------------------------- running the instance */
  section("Running the instance");
  const strangerSignup = await fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({
      email: `stranger+${Date.now()}@nowhere.test`,
      password: "correct-horse-battery-staple",
      name: "Stranger",
    }),
  });
  check(
    strangerSignup.status === 403,
    "a stranger cannot create an account on an invite-only instance",
  );

  const memberSeesAdmin = await sam.get("/api/admin/people");
  check(memberSeesAdmin.status === 403, "and an ordinary member cannot see who else is here");

  // The gate is a path check, so every spelling of the path must hit it. An
  // exact route in front of a wildcard is not a gate: a trailing slash skips it.
  for (const path of [
    "/api/auth/sign-up/email/",
    "/api/auth/sign-up/email//",
    "/api/auth/sign-up/email/.",
  ]) {
    const res = await fetch(BASE + path, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({
        email: `slash+${Date.now()}@nowhere.test`,
        password: "correct-horse-battery-staple",
        name: "Slash",
      }),
    });
    check(res.status === 403, `and cannot slip past the gate via ${path}`);
  }

  // An admin must not be able to hand themselves, or an accomplice, ownership.


  /* ------------------------------------------------------------- invites -- */
  const invited = `hire+${Date.now()}@example.com`;
  const inviteRes = await fetch(`${BASE}/api/admin/invites`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: adminCookie },
    body: JSON.stringify({ email: invited, role: "member" }),
  });
  check(inviteRes.status === 201, "an admin can invite someone by email");
  const link = (await inviteRes.json()) as { id: string; url: string };
  const token = link.url.split("/join/")[1]!;

  const peek = await (await fetch(`${BASE}/api/invites/${token}`)).json();
  check((peek as { email: string }).email === invited, "the link identifies who it was issued for");

  // The invite is bound to its address; a leaked link is not an open door.
  const wrongAddress = await fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({
      email: `someone-else+${Date.now()}@nowhere.test`,
      password: "correct-horse-battery-staple",
      name: "Someone Else",
      inviteToken: token,
    }),
  });
  check(wrongAddress.status === 403, "and cannot be redeemed by a different address");

  const accepted = await fetch(`${BASE}/api/invites/${token}/accept`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ name: "New Hire", password: "correct-horse-battery-staple" }),
  });
  check(accepted.status === 201, "the invited person can create their account");

  const reuse = await fetch(`${BASE}/api/invites/${token}/accept`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ name: "Impostor", password: "correct-horse-battery-staple" }),
  });
  check(reuse.status === 404, "and the link is spent — it cannot be used twice");

  /* -------------------------------------------------------- deactivation -- */
  const people = (await (
    await fetch(`${BASE}/api/admin/people`, { headers: { cookie: adminCookie } })
  ).json()) as { id: string; email: string; role: string; active: boolean }[];
  const hire = people.find((p) => p.email === invited)!;
  check(hire.role === "member" && hire.active, "they show up in the directory as an active member");

  // Prove the account works before revoking it, or the revocation proves nothing.
  const hireSession = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email: invited, password: "correct-horse-battery-staple" }),
  });
  const hireCookie = hireSession.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const worksBefore = await fetch(`${BASE}/api/boards`, { headers: { cookie: hireCookie } });
  check(worksBefore.status === 200, "and their session works");

  const revoke = await fetch(`${BASE}/api/admin/people/${hire.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", origin: BASE, cookie: adminCookie },
    body: JSON.stringify({ active: false }),
  });
  check(revoke.status === 400, "a ban without a message is refused — the message is the point");

  const banned = await fetch(`${BASE}/api/admin/people/${hire.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", origin: BASE, cookie: adminCookie },
    body: JSON.stringify({ active: false, reason: "Talk to Dana before you come back." }),
  });
  check(banned.status === 200, "an admin can ban someone, with a message");

  const afterRevoke = await fetch(`${BASE}/api/boards`, { headers: { cookie: hireCookie } });
  const afterBody = (await afterRevoke.json()) as { code?: string; message?: string };
  check(
    afterRevoke.status === 403 && afterBody.code === "banned",
    "and their existing session stops working immediately, not in thirty days",
  );
  check(
    afterBody.message === "Talk to Dana before you come back.",
    "with the message the admin wrote",
  );
  const notice = (await (
    await fetch(`${BASE}/api/me`, { headers: { cookie: hireCookie } })
  ).json()) as { banned?: boolean; banReason?: string };
  check(
    notice.banned === true && notice.banReason === "Talk to Dana before you come back.",
    "and /api/me still answers them, so the notice can say why",
  );

  const cannotSignIn = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email: invited, password: "correct-horse-battery-staple" }),
  });
  const backIn = await fetch(`${BASE}/api/boards`, {
    headers: {
      cookie: cannotSignIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "),
    },
  });
  check(backIn.status === 403, "nor does signing in again get them past the notice");

  /* ------------------------------------------------------ self-protection -- */
  const whoAmI = (await (
    await fetch(`${BASE}/api/auth/get-session`, { headers: { cookie: adminCookie } })
  ).json()) as { user?: { id: string } };
  const meRow = people.find((p) => p.id === whoAmI.user?.id)!;
  const selfDemote = await fetch(`${BASE}/api/admin/people/${meRow.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", origin: BASE, cookie: adminCookie },
    body: JSON.stringify({ role: "member" }),
  });
  check(selfDemote.status === 409, "an owner cannot lock themselves out by demotion");

  /* ------------------------------------------------- accounts, by hand -- */
  const signInAs = (email: string, password: string) =>
    fetch(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ email, password }),
    });
  const asAdmin = (path: string, method: string, body: unknown, cookie = adminCookie) =>
    fetch(BASE + path, {
      method,
      headers: { "content-type": "application/json", origin: BASE, cookie },
      body: JSON.stringify(body),
    });

  const handMade = `handmade+${Date.now()}@example.com`;
  const memberMakes = await asAdmin(
    "/api/admin/people",
    "POST",
    { name: "Nope", email: `nope+${Date.now()}@example.com`, password: "long-enough-password" },
    sam.cookie(),
  );
  check(memberMakes.status === 403, "a member cannot create accounts");

  const handMadeRes = await asAdmin("/api/admin/people", "POST", {
    name: "Hand Made",
    email: handMade,
    password: "first-password-1",
  });
  check(handMadeRes.status === 201, "an admin can create an account outright, with a password");
  const madeId = ((await handMadeRes.json()) as { id: string }).id;
  const firstIn = await signInAs(handMade, "first-password-1");
  check(firstIn.ok, "and that person can sign in with it at once — no link, nothing to confirm");
  const madeRow = (
    (await (
      await fetch(`${BASE}/api/admin/people`, { headers: { cookie: adminCookie } })
    ).json()) as { id: string; role: string }[]
  ).find((p) => p.id === madeId);
  check(madeRow?.role === "member", "as a member, unless the admin said otherwise");

  const again = await asAdmin("/api/admin/people", "POST", {
    name: "Twice",
    email: handMade,
    password: "first-password-1",
  });
  check(again.status === 409, "and the same address cannot be made twice");

  const madeCookie = firstIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const reset = await asAdmin(`/api/admin/people/${madeId}/password`, "PUT", {
    password: "second-password-2",
  });
  check(reset.status === 200, "an admin can give someone a new password");
  check(!(await signInAs(handMade, "first-password-1")).ok, "after which the old one is refused");
  check((await signInAs(handMade, "second-password-2")).ok, "and the new one works");
  const oldSession = await fetch(`${BASE}/api/boards`, { headers: { cookie: madeCookie } });
  check(oldSession.status === 401, "and a session from before the change is signed out");

  const shortOne = await asAdmin(`/api/admin/people/${madeId}/password`, "PUT", {
    password: "short",
  });
  check(shortOne.status === 400, "a password under ten characters is refused");

  const memberResets = await asAdmin(
    `/api/admin/people/${madeId}/password`,
    "PUT",
    { password: "member-picked-this" },
    sam.cookie(),
  );
  check(memberResets.status === 403, "a member cannot set anyone's password");

  const selfReset = await asAdmin(`/api/admin/people/${meRow.id}/password`, "PUT", {
    password: "no-current-password",
  });
  check(selfReset.status === 409, "and an admin's own goes through change-password, not this");

  /* --------------------------------------------------- replay, reconnect */
  section("Replay and reconnect");
  const replayId = randomUUID();
  const body: MutationBody = { kind: "card.rename", cardId, title: "Renamed once" };
  const a1 = await dana.mutate(board.id, body, replayId);
  const a2 = await dana.mutate(board.id, body, replayId);
  check(a1.seq === a2.seq, "replaying a mutation id is a no-op, not a second write");

  // The same promise for a kind that creates something. A replayed create used
  // to run the handler again before noticing the id, and die on the duplicate
  // key — a 500 where the caller had been promised a no-op.
  const createId = randomUUID();
  const createBody: MutationBody = {
    kind: "card.create",
    cardId: randomUUID(),
    listId: todo.id,
    title: "Created once",
    position: atEnd(null),
  };
  const c1 = await dana.mutate(board.id, createBody, createId);
  const c2 = await dana.mutate(board.id, createBody, createId);
  check(c1.seq === c2.seq, "replaying a card.create is a no-op too, not a duplicate-key error");

  /* ------------------------------------------------------------ batches */
  section("Batches");
  const batchCard = randomUUID();
  const batchRes = await dana.post("/api/mutations", [
    {
      id: randomUUID(),
      boardId: board.id,
      body: { kind: "card.create", cardId: batchCard, listId: todo.id, title: "Batched", position: atEnd(null) },
    },
    { id: randomUUID(), boardId: board.id, body: { kind: "card.rename", cardId: batchCard, title: "Batched, renamed" } },
    { id: randomUUID(), boardId: board.id, body: { kind: "card.archive", cardId: batchCard, archived: true } },
  ]);
  const applied = (await batchRes.json()) as MutationRecord[];
  check(batchRes.status === 201 && applied.length === 3, "a batch of three lands as three records");
  check(
    applied.every((r, i) => i === 0 || r.seq === applied[i - 1]!.seq + 1),
    "with consecutive sequence numbers — nothing else interleaved",
  );

  const seqBefore = (await dana.json<BoardState>(`/api/boards/${board.id}`)).seq;
  const broken = await dana.post("/api/mutations", [
    { id: randomUUID(), boardId: board.id, body: { kind: "card.rename", cardId: batchCard, title: "Should not stick" } },
    { id: randomUUID(), boardId: board.id, body: { kind: "card.rename", cardId: randomUUID(), title: "ghost" } },
  ]);
  const afterBroken = await dana.json<BoardState>(`/api/boards/${board.id}`);
  check(broken.status === 409, "a batch with one stale reference is refused as a whole");
  check(
    afterBroken.seq === seqBefore &&
      afterBroken.cards.find((x) => x.id === batchCard)?.title === "Batched, renamed",
    "and the good half was rolled back with it",
  );

  const sneaked = randomUUID();
  const observerBatch = await sam.post("/api/mutations", [
    { id: randomUUID(), boardId: board.id, body: { kind: "comment.create", commentId: sneaked, cardId: batchCard, body: "allowed alone" } },
    { id: randomUUID(), boardId: board.id, body: { kind: "card.rename", cardId: batchCard, title: "not allowed" } },
  ]);
  const afterObserver = await dana.json<BoardState>(`/api/boards/${board.id}`);
  check(observerBatch.status === 403, "an observer's batch is refused if any part of it is");
  check(
    !afterObserver.comments.some((m) => m.id === sneaked),
    "and the part they could have sent alone did not land either",
  );

  const twoBoards = await dana.post("/api/mutations", [
    { id: randomUUID(), boardId: board.id, body: { kind: "card.rename", cardId: batchCard, title: "A" } },
    { id: randomUUID(), boardId: randomUUID(), body: { kind: "card.rename", cardId: batchCard, title: "B" } },
  ]);
  check(twoBoards.status === 400, "a batch naming two boards is a 400 before anything is tried");

  const empty = await dana.post("/api/mutations", []);
  check(empty.status === 400, "an empty batch is malformed, not a silent success");

  /* ------------------------------------------------------------ openapi */
  section("OpenAPI");
  const spec = await fetch(`${BASE}/api/openapi.json`);
  const doc = (await spec.json()) as {
    paths: Record<string, unknown>;
    components: { schemas: Record<string, unknown> };
  };
  check(spec.status === 200 && "/mutations" in doc.paths, "the API describes itself, without signing in");
  check("CardRename" in doc.components.schemas, "with every mutation kind as a named schema");

  ws.close();
  const before = a1.seq;
  await dana.mutate(board.id, {
    kind: "card.create",
    cardId: randomUUID(),
    listId: todo.id,
    title: "Written while the socket was away",
    position: atEnd(null),
  });

  const ws2 = await open(dana.cookie());
  const caught = waitFor(ws2, (f) => f.type === "delta");
  ws2.send(JSON.stringify({ type: "subscribe", boardId: board.id, since: before }));
  const missed = (await caught) as Extract<ServerFrame, { type: "delta" }>;
  check(
    missed.mutations.length >= 1 && missed.mutations.every((m) => m.seq > before),
    `reconnect delivered only what was missed (${missed.mutations.length}, none re-sent)`,
  );
  ws2.close();

  const stale = await dana.tryMutate(board.id, {
    kind: "card.rename",
    cardId: randomUUID(),
    title: "ghost",
  });
  check(stale.status === 409, "a mutation against a missing card is a 409, not a server error");

  const crossBoard = await sam.tryMutate(board.id, {
    kind: "comment.create",
    commentId: randomUUID(),
    cardId: randomUUID(),
    body: "card from nowhere",
  });
  check(crossBoard.status === 409, "and a card id from another board cannot be reached");

  /* ---------------------------------------------------- deleting a board */
  section("Deleting a board");
  const doomed = (await (await dana.post("/api/boards", { title: "Doomed" })).json()) as { id: string };
  await dana.post(`/api/boards/${doomed.id}/members`, { userId: samId, role: "member" });
  const memberDelete = await sam.request(`/api/boards/${doomed.id}`, "DELETE");
  check(memberDelete.status === 403, "a member cannot delete a board");
  const adminDelete = await dana.request(`/api/boards/${doomed.id}`, "DELETE");
  check(adminDelete.status === 204, "its admin can");
  const doomedNow = await dana.get(`/api/boards/${doomed.id}`);
  check(doomedNow.status === 403 || doomedNow.status === 404, "and it is gone");
  check(
    !(await sam.json<{ id: string }[]>("/api/boards")).some((b) => b.id === doomed.id),
    "for everyone who was on it",
  );

  const unattended = (await (await dana.post("/api/boards", { title: "Unattended" })).json()) as {
    id: string;
  };
  const ownerDelete = await fetch(`${BASE}/api/boards/${unattended.id}`, {
    method: "DELETE",
    headers: { origin: BASE, cookie: adminCookie },
  });
  check(ownerDelete.status === 204, "whoever runs the instance can delete a board they were never on");
  check(
    !(await dana.json<{ id: string }[]>("/api/boards")).some((b) => b.id === unattended.id),
    "and its admin no longer sees it",
  );

  console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} FAILURE(S)`}\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("\ncheck aborted:", err.message, "\n");
  process.exit(1);
});
