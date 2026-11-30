import { useMemo, useRef, useState } from "react";
import type { Account } from "../../shared/types";

export interface SearchOption {
  value: string;
  label: string;
  /** Heading the option is listed under; also searched. */
  group?: string;
  disabled?: boolean;
}

/** Lower-case, dashes made alike, so "credit card - cc" finds "Credit Card – CC". */
const norm = (s: string) => s.toLowerCase().replace(/[–—-]/g, "-");

/** Every typed word must appear somewhere in the option, in any order. */
export function matches(o: SearchOption, query: string): boolean {
  const hay = norm(`${o.label} ${o.group ?? ""}`);
  return norm(query)
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

/**
 * A dropdown you can type into: words match in any order ("patrick card" finds
 * "2196 Credit Card – CC Patrick Cuartero"). Arrow keys and Enter pick; Escape closes.
 */
export function SearchSelect({
  value,
  onChange,
  options,
  placeholder = "Type to search…",
  disabled = false,
  clearable = false,
}: {
  value: string;
  onChange: (value: string) => void;
  options: SearchOption[];
  placeholder?: string;
  disabled?: boolean;
  /** Shows an × to empty an optional choice. */
  clearable?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const selected = options.find((o) => o.value === value);
  const shown = useMemo(() => options.filter((o) => matches(o, query)), [options, query]);

  function pick(o: SearchOption) {
    if (o.disabled) return;
    onChange(o.value);
    setOpen(false);
    setQuery("");
  }

  function move(step: number) {
    const next = Math.max(0, Math.min(shown.length - 1, active + step));
    setActive(next);
    listRef.current?.querySelectorAll("li[data-i]")[next]?.scrollIntoView({ block: "nearest" });
  }

  let lastGroup: string | undefined;
  return (
    <div className="search-select">
      <input
        value={open ? query : (selected?.label ?? "")}
        placeholder={selected ? selected.label : placeholder}
        disabled={disabled}
        onFocus={() => {
          setOpen(true);
          setQuery("");
          setActive(0);
        }}
        onBlur={() => setOpen(false)}
        onClick={() => {
          if (!open) {
            setOpen(true);
            setQuery("");
            setActive(0);
          }
        }}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") (e.preventDefault(), setOpen(true), move(1));
          else if (e.key === "ArrowUp") (e.preventDefault(), move(-1));
          else if (e.key === "Enter" && open) {
            e.preventDefault();
            if (shown[active]) pick(shown[active]);
          } else if (e.key === "Escape") setOpen(false);
        }}
      />
      {clearable && value && !open && !disabled && (
        <button type="button" className="link clear" aria-label="Clear" onClick={() => onChange("")}>
          ×
        </button>
      )}
      {open && (
        <ul ref={listRef} role="listbox">
          {shown.length === 0 && <li className="muted">No match</li>}
          {shown.map((o, i) => {
            const heading = o.group && o.group !== lastGroup ? o.group : null;
            lastGroup = o.group;
            return (
              <li key={o.value} className="option-wrap">
                {heading && <div className="group">{heading}</div>}
                <div
                  data-i={i}
                  role="option"
                  aria-selected={i === active}
                  className={`option${i === active ? " active" : ""}${o.value === value ? " chosen" : ""}${o.disabled ? " disabled" : ""}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(o);
                  }}
                  onMouseEnter={() => setActive(i)}
                >
                  {o.label}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Account picker: searchable by code and any words of the name, listed under its statement line. */
export function AccountSearch({
  accounts,
  value,
  onChange,
  placeholder = "Type code or any words of the account…",
  disabled,
  showCode = true,
}: {
  accounts: Account[];
  value: string;
  onChange: (code: string) => void;
  placeholder?: string;
  disabled?: boolean;
  showCode?: boolean;
}) {
  const options = useMemo(() => {
    // Keep each statement line's accounts together, in the order the lines first appear.
    const groups = [...new Set(accounts.map((a) => a.statementLine))];
    return groups.flatMap((g) =>
      accounts.filter((a) => a.statementLine === g).map((a) => ({ value: a.code, label: showCode ? `${a.code} ${a.name}` : a.name, group: g ?? undefined })),
    );
  }, [accounts, showCode]);
  return <SearchSelect value={value} onChange={onChange} options={options} placeholder={placeholder} disabled={disabled} />;
}
