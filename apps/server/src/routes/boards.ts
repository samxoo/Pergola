import { zValidator } from "@hono/zod-validator";
import { and, asc, desc, eq, inArray, isNotNull, isNull, like, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { MAX_BATCH, MutationEnvelope, atEnd, type BoardState } from "@pergola/shared";
import { db } from "../db/index.js";
import {
  attachment,
  board,
  boardMember,
  card,
  cardLabel,
  customField,
  label,
  list,
  mutation,
  rule,
  user,
} from "../db/schema.js";
import { exportBoard, importPergola, PergolaExport } from "../import/pergola.js";
import { importTrello, TrelloExport } from "../import/trello.js";
import { commitAndDispatchAll } from "../automation/dispatch.js";
import { boardsFor, group, searchCards, snapshot } from "../boards/read.js";
import { FILE_URL, storage } from "./files.js";
import { since } from "../mutations/commit.js";
import { Stale } from "../mutations/handlers.js";
import {
  actorOf,
  authorizeRead,
  authorizeWrite,
  Forbidden,
  requireUser,
  runsInstance,
  type Env,
} from "../auth/guard.js";

/** One change, or several that must land together. */
export const MutationInput = z.union([
  MutationEnvelope,
  z.array(MutationEnvelope).min(1).max(MAX_BATCH),
]);

/** The six a board starts with, so labelling works before anyone configures it. */
const STARTER_LABELS = ["green", "yellow", "orange", "red", "purple", "blue"];

export const boards = new Hono<Env>()
  .use("*", requireUser)

  /*
   * Reject a malformed board id before it reaches Postgres.
   *
   * Otherwise every route taking :id turns a typo into a 500 and a stack trace,
   * which buries the real faults among the noise.
   */
  .use("/boards/:id/*", async (c, next) => {
    if (!z.uuid().safeParse(c.req.param("id")).success) {
      return c.json({ message: "Not a board id" }, 400);
    }
    await next();
  })

  /**
   * The boards this person can open.
   *
   * For a member, the boards they belong to. For whoever runs the instance,
   * every board on it — `member` says which of those they actually sit on, so
   * the home page can keep the two apart. Counts ride along for the tiles.
   */
  .get("/boards", async (c) => {
    return c.json(await boardsFor(actorOf(c)));
  })

  .post(
    "/boards",
    zValidator("json", z.object({ title: z.string().min(1).max(200) })),
    async (c) => {
      const { title } = c.req.valid("json");
      const actor = actorOf(c);

      const created = await db.transaction(async (tx) => {
        const [b] = await tx.insert(board).values({ title, createdBy: actor.id }).returning();
        // Whoever makes a board administers it.
        await tx.insert(boardMember).values({
          boardId: b!.id,
          userId: actor.id,
          role: "admin",
        });
        // A board with no lists is a dead end, so start it the way people expect.
        let pos: string | null = null;
        for (const name of ["To do", "Doing", "Done"]) {
          pos = atEnd(pos);
          await tx.insert(list).values({ boardId: b!.id, title: name, position: pos });
        }
        let lpos: string | null = null;
        for (const color of STARTER_LABELS) {
          lpos = atEnd(lpos);
          await tx.insert(label).values({ boardId: b!.id, name: "", color, position: lpos });
        }
        return b!;
      });

      return c.json({ id: created.id, title: created.title, seq: created.seq }, 201);
    },
  )

  /** Full snapshot plus the cursor it reflects. The client syncs forward from here. */
  .get("/boards/:id", async (c) => {
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) return c.json({ message: "Not a board id" }, 400);
    await authorizeRead(id, actorOf(c));

    const state = await snapshot(id);
    if (!state) return c.json({ message: "No such board" }, 404);
    return c.json(state);
  })

  /**
   * Duplicate a board — the template mechanism.
   *
   * A separate "template" entity would be a second thing to keep in sync with
   * boards forever. A board you can copy is the same feature with none of that:
   * make one, call it "Sprint template", copy it every fortnight.
   */
  .post(
    "/boards/:id/duplicate",
    zValidator("json", z.object({
      title: z.string().min(1).max(200),
      withCards: z.boolean().default(false),
    })),
    async (c) => {
      const sourceId = c.req.param("id");
      await authorizeRead(sourceId, actorOf(c));
      const { title, withCards } = c.req.valid("json");
      const actor = actorOf(c);

      const created = await db.transaction(async (tx) => {
        const [b] = await tx.insert(board).values({ title, createdBy: actor.id }).returning();
        const boardId = b!.id;
        await tx.insert(boardMember).values({ boardId, userId: actor.id, role: "admin" });

        const [srcLists, srcLabels, srcFields] = await Promise.all([
          tx.select().from(list).where(eq(list.boardId, sourceId)).orderBy(asc(list.position)),
          tx.select().from(label).where(eq(label.boardId, sourceId)).orderBy(asc(label.position)),
          tx
            .select()
            .from(customField)
            .where(eq(customField.boardId, sourceId))
            .orderBy(asc(customField.position)),
        ]);

        const labelMap = new Map<string, string>();
        for (const l of srcLabels) {
          const [row] = await tx
            .insert(label)
            .values({ boardId, name: l.name, color: l.color, position: l.position })
            .returning({ id: label.id });
          labelMap.set(l.id, row!.id);
        }
        for (const f of srcFields) {
          await tx.insert(customField).values({
            boardId,
            name: f.name,
            type: f.type,
            options: f.options,
            position: f.position,
          });
        }

        const listMap = new Map<string, string>();
        for (const l of srcLists) {
          const [row] = await tx
            .insert(list)
            .values({ boardId, title: l.title, position: l.position, wipLimit: l.wipLimit })
            .returning({ id: list.id });
          listMap.set(l.id, row!.id);
        }

        let cards = 0;
        if (withCards) {
          // Archived cards are history, not structure — a copy starts clean.
          const srcCards = await tx
            .select()
            .from(card)
            .where(and(eq(card.boardId, sourceId), isNull(card.archivedAt)))
            .orderBy(asc(card.position));
          const srcLabelLinks = srcCards.length
            ? await tx
                .select()
                .from(cardLabel)
                .where(inArray(cardLabel.cardId, srcCards.map((x) => x.id)))
            : [];
          const linksByCard = group(srcLabelLinks, (r) => r.cardId, (r) => r.labelId);

          for (const sc of srcCards) {
            const listId = listMap.get(sc.listId);
            if (!listId) continue;
            cards += 1;
            const [row] = await tx
              .insert(card)
              .values({
                boardId,
                listId,
                position: sc.position,
                number: cards,
                title: sc.title,
                descMd: sc.descMd,
                // Dates and people belong to the original run of work, not the copy.
              })
              .returning({ id: card.id });
            for (const oldLabelId of linksByCard.get(sc.id) ?? []) {
              const newLabelId = labelMap.get(oldLabelId);
              if (newLabelId) {
                await tx
                  .insert(cardLabel)
                  .values({ cardId: row!.id, labelId: newLabelId })
                  .onConflictDoNothing();
              }
            }
          }
          await tx.update(board).set({ cardSeq: cards }).where(eq(board.id, boardId));
        }

        return { id: boardId, title, lists: srcLists.length, labels: srcLabels.length, cards };
      });

      return c.json(created, 201);
    },
  )

  /** Who is on this board. Admins only — membership is not public. */
  .post(
    "/boards/:id/members",
    zValidator("json", z.object({
      userId: z.string().min(1),
      role: z.enum(["admin", "member", "observer"]).default("member"),
    })),
    async (c) => {
      const boardId = c.req.param("id");
      const role = await authorizeRead(boardId, actorOf(c));
      if (role !== "admin") return c.json({ message: "Only an admin can invite people" }, 403);

      const { userId, role: newRole } = c.req.valid("json");
      const [exists] = await db.select({ id: user.id }).from(user).where(eq(user.id, userId)).limit(1);
      if (!exists) return c.json({ message: "No such person" }, 404);

      /*
       * The same last-admin rule the removal route enforces.
       *
       * This route can also demote, and an admin demoting themselves leaves a
       * board nobody can administer: no invites, no rules, no structural edits,
       * and no way back.
       */
      if (newRole !== "admin") {
        const admins = await db
          .select({ userId: boardMember.userId })
          .from(boardMember)
          .where(and(eq(boardMember.boardId, boardId), eq(boardMember.role, "admin")));
        if (admins.length === 1 && admins[0]?.userId === userId) {
          return c.json({ message: "A board needs at least one admin" }, 409);
        }
      }

      await db
        .insert(boardMember)
        .values({ boardId, userId, role: newRole })
        .onConflictDoUpdate({
          target: [boardMember.boardId, boardMember.userId],
          set: { role: newRole },
        });
      return c.json({ userId, role: newRole }, 201);
    },
  )

  /**
   * Delete a board, and everything on it.
   *
   * For the board's admins, and for whoever runs the instance — an owner or
   * admin sees every board and can remove one nobody is looking after. Rows go
   * with the board by cascade, the log included: history belongs to the board,
   * and a board that no longer exists has none. Uploaded bytes do not cascade,
   * so they are removed afterwards and best effort. The row is the truth: a
   * stray file on a volume costs kilobytes, whereas a board whose row survived
   * a storage hiccup would be a phantom on everyone's home page.
   *
   * There is no undo. Archiving a card is the reversible action; this is the
   * one for a board that should not be there at all.
   */
  .delete("/boards/:id", async (c) => {
    const boardId = c.req.param("id");
    const role = await authorizeRead(boardId, actorOf(c));
    if (role !== "admin") return c.json({ message: "Only an admin can delete a board" }, 403);

    const uploads = await db
      .select({ id: attachment.id })
      .from(attachment)
      .innerJoin(card, eq(card.id, attachment.cardId))
      .where(and(eq(card.boardId, boardId), like(attachment.url, `${FILE_URL}%`)));

    await db.delete(board).where(eq(board.id, boardId));

    for (const { id } of uploads) {
      await storage.delete(id).catch((err) => console.error("[boards] orphaned upload", id, err));
    }
    return c.body(null, 204);
  })

  .delete("/boards/:id/members/:userId", async (c) => {
    const boardId = c.req.param("id");
    const actor = actorOf(c);
    const role = await authorizeRead(boardId, actor);
    const target = c.req.param("userId");
    // Leaving is always allowed; removing someone else needs admin.
    if (role !== "admin" && target !== actor.id) {
      return c.json({ message: "Only an admin can remove people" }, 403);
    }
    const admins = await db
      .select({ userId: boardMember.userId })
      .from(boardMember)
      .where(and(eq(boardMember.boardId, boardId), eq(boardMember.role, "admin")));
    if (admins.length === 1 && admins[0]?.userId === target) {
      // A board nobody can administer is a board nobody can fix.
      return c.json({ message: "A board needs at least one admin" }, 409);
    }
    await db
      .delete(boardMember)
      .where(and(eq(boardMember.boardId, boardId), eq(boardMember.userId, target)));
    return c.body(null, 204);
  })

  /**
   * Import a Trello board export.
   *
   * Nobody migrates a tool they have to re-key by hand, so this accepts the JSON
   * Trello gives you verbatim and tells you plainly what it could not carry over.
   */
  .post("/import/trello", zValidator("json", TrelloExport), async (c) => {
    const result = await importTrello(c.req.valid("json"), actorOf(c).id);
    return c.json(result, 201);
  })

  /**
   * Take your data with you.
   *
   * An importer without an exporter is a one-way door, which is the opposite of
   * what self-hosting is for. The result re-imports into any Pergola instance.
   */
  .get("/boards/:id/export", async (c) => {
    const boardId = c.req.param("id");
    await authorizeRead(boardId, actorOf(c));
    const data = await exportBoard(boardId);
    const slug = data.board.title.replace(/[^\w-]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
    return c.json(data, 200, {
      "content-disposition": `attachment; filename="${slug || "board"}.pergola.json"`,
    });
  })

  .post(
    "/import/pergola",
    zValidator("json", z.object({ title: z.string().max(200).optional(), data: PergolaExport })),
    async (c) => {
      const { title, data } = c.req.valid("json");
      return c.json(await importPergola(data, actorOf(c).id, title), 201);
    },
  )

  /** Find someone to invite. Exact email only — this is not a user directory. */
  .get("/people", async (c) => {
    const email = (c.req.query("email") ?? "").trim().toLowerCase();
    if (!email) return c.json([]);
    const rows = await db
      .select({ id: user.id, name: user.name, email: user.email, image: user.image })
      .from(user)
      .where(eq(user.email, email))
      .limit(1);
    return c.json(rows);
  })

  /**
   * Search every board this person belongs to.
   *
   * Postgres does the ranking against the generated tsvector column, so there is
   * no second search service to run, keep in sync, or explain to a self-hoster.
   */
  .get("/search", async (c) => {
    return c.json(await searchCards(actorOf(c), c.req.query("q") ?? ""));
  })

  /**
   * The activity feed.
   *
   * Not a separate table that can disagree with reality — the same mutation log
   * that drives live sync and undo, read backwards and given names. Filtering by
   * card means matching on the payload, which is what the jsonb column is for.
   */
  .get("/boards/:id/activity", async (c) => {
    const boardId = c.req.param("id");
    await authorizeRead(boardId, actorOf(c));
    const cardId = c.req.query("cardId");
    const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 200);

    const rows = await db
      .select({
        id: mutation.id,
        seq: mutation.seq,
        kind: mutation.kind,
        payload: mutation.payload,
        ruleId: mutation.ruleId,
        createdAt: mutation.createdAt,
        actorId: mutation.actorId,
        actorName: user.name,
        ruleName: rule.name,
      })
      .from(mutation)
      .leftJoin(user, eq(user.id, mutation.actorId))
      .leftJoin(rule, eq(rule.id, mutation.ruleId))
      .where(
        cardId
          ? and(
              eq(mutation.boardId, boardId),
              // Most card mutations name the card directly in the payload.
              sql`${mutation.payload}->>'cardId' = ${cardId}`,
            )
          : eq(mutation.boardId, boardId),
      )
      .orderBy(desc(mutation.seq))
      .limit(limit);

    return c.json(
      rows.map((r) => ({
        id: r.id,
        seq: r.seq,
        body: r.payload,
        actorId: r.actorId,
        actorName: r.actorName,
        ruleName: r.ruleName,
        createdAt: r.createdAt.toISOString(),
      })),
    );
  })

  /**
   * Everything after a cursor. On a serverless deployment this is how an open
   * board stays current: the client asks here instead of holding a stream open.
   */
  .get("/boards/:id/since/:seq", async (c) => {
    const id = c.req.param("id");
    const seq = Number(c.req.param("seq"));
    if (!Number.isFinite(seq)) return c.json({ message: "Not a sequence number" }, 400);
    await authorizeRead(id, actorOf(c));
    return c.json(await since(id, seq));
  })

  /**
   * The only endpoint that changes a board's contents.
   *
   * One envelope, or an array of them applied as a single atomic change: every
   * mutation in the array lands or none does, in one transaction under one
   * sequence lock. A caller changing three things on a card sends three
   * envelopes and never has to reason about the second failing after the first.
   * The response has the shape of the request — a record for an envelope, an
   * array of records for an array — so a client that sends one is unchanged.
   */
  .post("/mutations", zValidator("json", MutationInput), async (c) => {
    const input = c.req.valid("json");
    const batch = Array.isArray(input);
    const envelopes = batch ? input : [input];
    const actor = actorOf(c);

    const boardId = envelopes[0]!.boardId;
    if (envelopes.some((e) => e.boardId !== boardId)) {
      return c.json({ message: "A batch must stay on one board" }, 400);
    }

    try {
      // Authorise every kind before applying any: a batch an observer may not
      // send should be refused whole, not applied up to the first refusal.
      for (const kind of new Set(envelopes.map((e) => e.body.kind))) {
        await authorizeWrite(boardId, actor, kind);
      }
      const records = await commitAndDispatchAll(envelopes, actor.id);
      return c.json(batch ? records : records[0], 201);
    } catch (err) {
      if (err instanceof Forbidden) return c.json({ message: err.message }, 403);
      // A stale reference means someone else already moved or removed the thing.
      // That is an ordinary race, not a server fault — say so plainly.
      if (err instanceof Stale) return c.json({ message: err.message }, 409);
      throw err;
    }
  });

export type BoardsRoutes = typeof boards;
