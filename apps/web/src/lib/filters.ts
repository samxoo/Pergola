import { searchTerms, toLatin, whereFound, type BoardState, type Card } from "@pergola/shared";

export type Due = "any" | "overdue" | "soon" | "dated" | "undated";

/** Which of a card's dates the from–to range is about. */
export type DateField = "created" | "due";

export type Filter = {
  text: string;
  labelIds: string[];
  assigneeIds: string[];
  due: Due;
  dateField: DateField;
  /** Days as a date input gives them — "2026-12-01", or "" for open-ended. Both inclusive. */
  from: string;
  to: string;
};

export const EMPTY: Filter = {
  text: "",
  labelIds: [],
  assigneeIds: [],
  due: "any",
  dateField: "created",
  from: "",
  to: "",
};

/** Is anything in the filter panel set? The search box is always in view and speaks for itself. */
export const isPanelActive = (f: Filter): boolean =>
  f.labelIds.length > 0 ||
  f.assigneeIds.length > 0 ||
  f.due !== "any" ||
  f.from !== "" ||
  f.to !== "";

export const isActive = (f: Filter): boolean => f.text.trim() !== "" || isPanelActive(f);

type Written = {
  /** Everything but the title: the description, then comments, then checklist items. */
  texts: string[];
  /**
   * All of it, lower-cased, for the test itself — with the title and number,
   * and what the card shows rather than says: its list, labels, files and fields.
   */
  all: string;
  /** Who made the card and who it is on, spelled in Latin, so either script finds them. */
  people: string;
};

/*
 * What each card says, gathered once per version of the board rather than once
 * per card per keystroke. The reducer never mutates a state, so a new object is
 * exactly when this is out of date.
 */
const gathered = new WeakMap<BoardState, Map<string, Written>>();

function writtenOn(state: BoardState, card: Card): Written | undefined {
  let byCard = gathered.get(state);
  if (!byCard) {
    const texts = new Map<string, string[]>(
      state.cards.map((c) => [c.id, c.descMd ? [c.descMd] : []]),
    );
    for (const m of state.comments) texts.get(m.cardId)?.push(m.body);
    const cardOf = new Map(state.checklists.map((cl) => [cl.id, cl.cardId]));
    for (const i of state.items) texts.get(cardOf.get(i.checklistId) ?? "")?.push(i.text);

    const files = new Map<string, string[]>();
    for (const a of state.attachments) files.set(a.cardId, [...(files.get(a.cardId) ?? []), a.name]);
    const listTitle = new Map(state.lists.map((l) => [l.id, l.title]));
    const labelName = new Map(state.labels.map((l) => [l.id, l.name]));
    const memberName = new Map(state.members.map((m) => [m.id, m.name]));
    // A checkbox's "true" or a date's ISO string is nothing anyone would type.
    const typed = new Set(
      state.fields.filter((f) => f.type !== "checkbox" && f.type !== "date").map((f) => f.id),
    );

    byCard = new Map(
      state.cards.map((c) => {
        const own = texts.get(c.id) ?? [];
        const shown = [
          listTitle.get(c.listId) ?? "",
          ...c.labelIds.map((id) => labelName.get(id) ?? ""),
          ...(files.get(c.id) ?? []),
          ...Object.entries(c.fields).flatMap(([id, v]) => (typed.has(id) ? [v] : [])),
        ];
        const names = [
          (c.createdBy && memberName.get(c.createdBy)) || c.createdByName || "",
          ...c.assigneeIds.map((id) => memberName.get(id) ?? ""),
        ];
        return [
          c.id,
          {
            texts: own,
            all: [c.title, `prg-${c.number}`, ...own, ...shown, ...names].join("\n").toLowerCase(),
            people: toLatin(names.join("\n")),
          },
        ];
      }),
    );
    gathered.set(state, byCard);
  }
  return byCard.get(card.id);
}

/**
 * Does this card survive the filter?
 *
 * Within a facet the test is "any of" — picking two labels widens the result.
 * Across facets it is "all of" — a label *and* an assignee narrows it. That is
 * what people expect from filters, and it is the opposite of what you get by
 * writing the obvious single loop.
 */
export function matches(state: BoardState, card: Card, f: Filter): boolean {
  const terms = searchTerms(f.text);
  if (terms.length) {
    const w = writtenOn(state, card);
    if (!w || !terms.every((t) => w.all.includes(t) || w.people.includes(toLatin(t)))) return false;
  }

  if (f.labelIds.length && !f.labelIds.some((id) => card.labelIds.includes(id))) return false;
  if (f.assigneeIds.length && !f.assigneeIds.some((id) => card.assigneeIds.includes(id)))
    return false;

  if (f.due !== "any") {
    const due = card.dueAt ? new Date(card.dueAt).getTime() : null;
    if (f.due === "undated" && due !== null) return false;
    if (f.due === "dated" && due === null) return false;
    if (f.due === "overdue" && (due === null || due >= Date.now())) return false;
    // "Soon" is the next 48 hours: long enough to act on, short enough to mean it.
    if (f.due === "soon" && (due === null || due < Date.now() || due > Date.now() + 48 * 3600_000))
      return false;
  }

  if (f.from || f.to) {
    const at = f.dateField === "created" ? card.createdAt : card.dueAt;
    if (!at) return false;
    // Compared as days, in the reader's own time zone: a card made at 23:50 is
    // from the day its face says, and "to the 5th" takes in all of the 5th.
    const day = localDay(at);
    // Picked back to front, it is still plainly the days between the two.
    const [from, to] = f.from && f.to && f.from > f.to ? [f.to, f.from] : [f.from, f.to];
    if (from && day < from) return false;
    if (to && day > to) return false;
  }

  return true;
}

/** "2026-12-01", the way a date input spells it, so the two compare as text. */
function localDay(iso: string): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** The line that made the search find this card, when its title does not say. */
export function foundIn(state: BoardState, card: Card, f: Filter): string | null {
  const terms = searchTerms(f.text);
  if (!terms.length) return null;
  return whereFound(card.title, writtenOn(state, card)?.texts ?? [], terms);
}

/** How many cards the current filter is hiding, for the "showing N of M" line. */
export function countVisible(state: BoardState, f: Filter) {
  const live = state.cards.filter((c) => !c.archivedAt);
  return { shown: live.filter((c) => matches(state, c, f)).length, total: live.length };
}
