import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { msg } from "../i18n";

const BATCH_SIZE = 10;

export function HistoryRows<T>({
  rows,
  children,
}: {
  rows: T[];
  children: (visible: T[]) => ReactNode;
}) {
  const [limit, setLimit] = useState(BATCH_SIZE);
  const list = useRef<HTMLDivElement>(null);
  const nextRow = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (nextRow.current === null) return;
    const buttons =
      list.current?.querySelectorAll<HTMLButtonElement>(".job-row");
    buttons?.[nextRow.current]?.focus();
    nextRow.current = null;
  }, [limit]);

  return (
    <div ref={list}>
      {children(rows.slice(0, limit))}
      {rows.length > limit && (
        <button
          type="button"
          className="history-more"
          onClick={() => {
            nextRow.current = limit;
            setLimit(limit + BATCH_SIZE);
          }}
        >
          {msg("Afficher plus")}
        </button>
      )}
    </div>
  );
}
