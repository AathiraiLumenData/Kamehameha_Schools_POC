import { useRef } from "react";
import { CheckIcon } from "./Icons";
import type { Progress } from "../types";

// Same four plain-English steps whether Claude uses the student data or the ksbe.edu website.
const STEPS = [
  "Understanding your question",
  "Looking up the information",
  "Analyzing the results",
  "Writing your answer",
];

// Which step is in progress, from what the backend reports.
function activeStep(p: Progress): number {
  if (p.phase === "reading") return 0;
  if (p.phase === "writing") return 3;
  if (p.phase === "web") return 1;
  // Data lookup: picking tables / writing the query = looking up; running it = analyzing.
  if (p.genieStatus === "PENDING_WAREHOUSE" || p.genieStatus === "EXECUTING_QUERY") return 2;
  if (p.genieStatus === "COMPLETED") return 2;
  return 1;
}

export default function WorkingState({ progress }: { progress: Progress }) {
  // Never move the checklist backwards (e.g. a data lookup followed by a website search).
  const maxStep = useRef(0);
  maxStep.current = Math.max(maxStep.current, activeStep(progress));
  const active = maxStep.current;

  return (
    <section className="working-card">
      <div className="working-header">
        <span>Working on it</span>
      </div>

      <ol className="step-list">
        {STEPS.map((label, i) => {
          const isDone = i < active;
          const isActive = i === active;
          return (
            <li key={label} className="step-item">
              <span className={`step-icon ${isDone ? "done" : isActive ? "active" : "pending"}`}>
                {isDone && <CheckIcon />}
              </span>
              <span style={{
                fontWeight: isActive ? 500 : 400,
                color: i > active ? "var(--muted)" : "var(--ink)",
              }}>
                {label}
              </span>
            </li>
          );
        })}
      </ol>

      <div className="skeleton-lines">
        <div className="skeleton-line" style={{ width: "100%" }} />
        <div className="skeleton-line" style={{ width: "82%" }} />
        <div className="skeleton-line" style={{ width: "64%" }} />
      </div>

      <span className="working-note">Some questions take up to a minute.</span>
    </section>
  );
}
