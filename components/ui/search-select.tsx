"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { ChevronDown, Search, X } from "lucide-react";
import { filterOptions } from "@/lib/search";

export interface SearchSelectOption {
  value: string;
  label: string;
  /**
   * Extra text the option can be found by but which is not in its label - a
   * part code, say, when the label shows the name and weight. Searching on
   * what is drawn alone would mean a code the shop reads off the drawing finds
   * nothing.
   */
  keywords?: string;
}

export interface SearchSelectProps {
  label?: string;
  options: SearchSelectOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** Shown when nothing matches what was typed. */
  emptyMessage?: string;
  /** Shown in place of the list when there is nothing to choose from at all. */
  noOptionsMessage?: string;
  disabled?: boolean;
  error?: string;
  helperText?: string;
  className?: string;
  id?: string;
}

/**
 * A picker that can be typed into.
 *
 * A native <select> cannot be searched: with a few hundred parts on the list,
 * finding one means scrolling a drop-down with the mouse, and the operator
 * already knows the part code - they just cannot use it. This takes the same
 * options and lets them type any part of the label or its keywords.
 *
 * Kept deliberately plain: an input, a list, and the keys you would expect
 * (arrows to move, Enter to pick, Escape to close). It is NOT a free-text
 * field - nothing is submitted unless it was chosen from the list, so a
 * mistyped code cannot become a value.
 */
export function SearchSelect({
  label,
  options,
  value,
  onChange,
  placeholder = "Search...",
  emptyMessage = "Nothing matches that",
  noOptionsMessage,
  disabled,
  error,
  helperText,
  className,
  id,
}: SearchSelectProps) {
  const inputId = id || React.useId();
  const listId = `${inputId}-list`;
  const [open, setOpen] = React.useState(false);
  /**
   * What has been typed, or null when nothing has been.
   *
   * Null is not "": it means the box is showing the chosen option's label
   * rather than a search. Collapsing the two would either wipe the selection
   * on focus or treat the displayed label as a query, which filters the list
   * down to the one thing already picked.
   */
  const [query, setQuery] = React.useState<string | null>(null);
  const [highlight, setHighlight] = React.useState(0);

  const wrapperRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const listRef = React.useRef<HTMLUListElement>(null);

  const selected = options.find((o) => o.value === value) ?? null;
  const visible = React.useMemo(
    () => (query === null ? options : filterOptions(options, query)),
    [options, query]
  );

  // A list that has changed under the cursor must not leave it off the end
  React.useEffect(() => {
    setHighlight((current) => (current < visible.length ? current : 0));
  }, [visible.length]);

  // Clicking or tabbing away closes without choosing - the same as Escape
  React.useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setQuery(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  // Keep the highlighted row on screen when the arrows walk past the edge
  React.useEffect(() => {
    if (!open) return;
    const row = listRef.current?.children[highlight] as HTMLElement | undefined;
    row?.scrollIntoView({ block: "nearest" });
  }, [highlight, open]);

  const choose = (option: SearchSelectOption) => {
    onChange(option.value);
    setQuery(null);
    setOpen(false);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      if (visible.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setHighlight((current) => (current + step + visible.length) % visible.length);
      return;
    }
    if (event.key === "Enter") {
      // Only swallowed when it is actually picking something, so Enter still
      // submits the form it sits in
      if (open && visible[highlight]) {
        event.preventDefault();
        choose(visible[highlight]);
      }
      return;
    }
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        setOpen(false);
        setQuery(null);
      }
      return;
    }
    if (event.key === "Tab") {
      setOpen(false);
      setQuery(null);
    }
  };

  const empty = options.length === 0;
  const shown = query === null ? selected?.label ?? "" : query;

  return (
    <div className="w-full" ref={wrapperRef}>
      {label && (
        <label
          htmlFor={inputId}
          className="mb-1.5 block text-sm font-medium text-[var(--foreground)]"
        >
          {label}
        </label>
      )}
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--muted-foreground)]" />
        <input
          id={inputId}
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          autoComplete="off"
          disabled={disabled || empty}
          placeholder={empty ? noOptionsMessage ?? placeholder : placeholder}
          value={shown}
          onChange={(e) => {
            setQuery(e.target.value);
            setHighlight(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={handleKeyDown}
          className={cn(
            "flex h-10 w-full rounded-md border bg-[var(--background)] pl-9 pr-16 py-2 text-sm transition-colors",
            "focus:outline-none focus:ring-2 focus:ring-[var(--primary)] focus:ring-offset-0",
            "disabled:cursor-not-allowed disabled:opacity-50",
            error
              ? "border-[var(--error)] focus:ring-[var(--error)]"
              : "border-[var(--border)]",
            className
          )}
        />
        {/* Clearing is a separate button so the typed text can be wiped
            without reaching for the keyboard, which is how a touchscreen on
            the shop floor is used */}
        {!disabled && !empty && shown !== "" && (
          <button
            type="button"
            tabIndex={-1}
            title="Clear"
            onClick={() => {
              onChange("");
              setQuery(null);
              setOpen(true);
              inputRef.current?.focus();
            }}
            className="absolute right-8 top-1/2 -translate-y-1/2 cursor-pointer rounded p-1 text-[var(--muted-foreground)] transition-colors hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--muted-foreground)]" />

        {open && !empty && (
          <ul
            id={listId}
            ref={listRef}
            role="listbox"
            className="absolute z-50 mt-1 max-h-64 w-full overflow-auto rounded-md border border-[var(--border)] bg-[var(--background)] py-1 shadow-lg"
          >
            {visible.length === 0 ? (
              <li className="px-3 py-2 text-sm text-[var(--muted-foreground)]">
                {emptyMessage}
              </li>
            ) : (
              visible.map((option, index) => (
                <li
                  key={option.value}
                  role="option"
                  aria-selected={option.value === value}
                  // Fires before the input's blur, so the click is not lost
                  onPointerDown={(e) => {
                    e.preventDefault();
                    choose(option);
                  }}
                  onMouseEnter={() => setHighlight(index)}
                  className={cn(
                    "cursor-pointer px-3 py-2 text-sm",
                    index === highlight
                      ? "bg-[var(--accent)] text-[var(--foreground)]"
                      : "text-[var(--foreground)]",
                    option.value === value && "font-semibold"
                  )}
                >
                  {option.label}
                </li>
              ))
            )}
          </ul>
        )}
      </div>
      {error && <p className="mt-1.5 text-sm text-[var(--error)]">{error}</p>}
      {helperText && !error && (
        <p className="mt-1.5 text-sm text-[var(--muted-foreground)]">{helperText}</p>
      )}
    </div>
  );
}
