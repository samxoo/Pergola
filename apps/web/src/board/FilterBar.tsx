import type { BoardState } from "@pergola/shared";
import { avatarColor, hexFor, initials } from "../lib/labels.js";
import {
  EMPTY,
  countVisible,
  isActive,
  type DateField,
  type Due,
  type Filter,
} from "../lib/filters.js";
import { Icon } from "../lib/Icon.js";
import { useT } from "../lib/i18n.js";

type Props = {
  state: BoardState;
  filter: Filter;
  onChange: (f: Filter) => void;
  archivedCount: number;
  onShowArchive: () => void;
};

const DUE_OPTIONS: { value: Due; label: string }[] = [
  { value: "any", label: "Any due date" },
  { value: "overdue", label: "Overdue" },
  { value: "soon", label: "Due soon" },
  { value: "dated", label: "Has a due date" },
  { value: "undated", label: "No due date" },
];

/**
 * Search this board, always in view.
 *
 * It narrows whichever view is open rather than listing results somewhere
 * else, so what it finds can be dragged, sorted and opened as usual. The count
 * and the way out sit beside it because they answer for the whole filter: with
 * the panel folded away, nothing else says why most of the board is missing.
 */
export function BoardSearch({
  state,
  filter,
  onChange,
}: Pick<Props, "state" | "filter" | "onChange">) {
  const t = useT();
  const { shown, total } = countVisible(state, filter);

  return (
    <search className="boardsearch">
      <div className="boardsearch-box">
        <Icon name="search" />
        <input
          type="search"
          value={filter.text}
          placeholder={t("Search this board")}
          aria-label={t("Search this board")}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="search"
          onChange={(e) => onChange({ ...filter, text: e.target.value })}
          onKeyDown={(e) => {
            // The results are already there. On a phone, Enter means "let me see them".
            if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
          }}
        />
      </div>
      {isActive(filter) && (
        <>
          <span className="filter-count mono" role="status">
            {t("{shown} of {total}", { shown, total })}
          </span>
          <button className="linkish" type="button" onClick={() => onChange(EMPTY)}>
            {t("Clear")}
          </button>
        </>
      )}
    </search>
  );
}

export function FilterBar({ state, filter, onChange, archivedCount, onShowArchive }: Props) {
  const t = useT();

  const toggle = (key: "labelIds" | "assigneeIds", id: string) =>
    onChange({
      ...filter,
      [key]: filter[key].includes(id)
        ? filter[key].filter((x) => x !== id)
        : [...filter[key], id],
    });

  return (
    <div className="filterbar">
      <div className="filter-dates" role="group" aria-label={t("Filter by date")}>
        <select
          className="btn"
          value={filter.dateField}
          aria-label={t("Which date")}
          onChange={(e) => onChange({ ...filter, dateField: e.target.value as DateField })}
        >
          <option value="created">{t("Date created")}</option>
          <option value="due">{t("Due date")}</option>
        </select>
        <label>
          <span>{t("From")}</span>
          <input
            type="date"
            value={filter.from}
            onChange={(e) => onChange({ ...filter, from: e.target.value })}
          />
        </label>
        <label>
          <span>{t("To")}</span>
          <input
            type="date"
            value={filter.to}
            onChange={(e) => onChange({ ...filter, to: e.target.value })}
          />
        </label>
      </div>

      <div className="filter-group" role="group" aria-label={t("Filter by label")}>
        {state.labels.map((l) => {
          const on = filter.labelIds.includes(l.id);
          return (
            <button
              key={l.id}
              type="button"
              className={`filter-label${on ? " on" : ""}`}
              style={{ background: on ? hexFor(l.color) : "transparent", borderColor: hexFor(l.color) }}
              title={l.name || l.color}
              aria-pressed={on}
              onClick={() => toggle("labelIds", l.id)}
            >
              <span className="sr-only">{l.name || l.color}</span>
            </button>
          );
        })}
      </div>

      <div className="filter-group" role="group" aria-label={t("Filter by member")}>
        {state.members.map((m) => {
          const on = filter.assigneeIds.includes(m.id);
          return (
            <button
              key={m.id}
              type="button"
              className={`filter-avatar${on ? " on" : ""}`}
              title={m.name || m.email}
              aria-pressed={on}
              onClick={() => toggle("assigneeIds", m.id)}
            >
              <span className="chip avatar small" style={{ background: avatarColor(m.id) }}>
                {initials(m.name || m.email)}
              </span>
            </button>
          );
        })}
      </div>

      <select
        className="btn"
        value={filter.due}
        aria-label={t("Filter by due date")}
        onChange={(e) => onChange({ ...filter, due: e.target.value as Due })}
      >
        {DUE_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {t(o.label)}
          </option>
        ))}
      </select>

      <span className="spacer" />

      {archivedCount > 0 && (
        <button className="btn" type="button" onClick={onShowArchive}>
          {t("Archive")} <span className="mono">{archivedCount}</span>
        </button>
      )}
    </div>
  );
}
