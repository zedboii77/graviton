import type { SwarmPlan as Plan, SwarmWorker } from '@graviton/shared';
import { StatusBall, statusText } from './swarm-parts';

/**
 * Who has a task: matched by the plan's own link first, then by an exact name or @mention.
 * A name that merely appears inside a sentence ("write tests") does not count.
 */
export function agentForTask(id: string, label: string, workers: SwarmWorker[]): SwarmWorker | undefined {
  const text = label.toLowerCase();
  const mentioned = new Set((text.match(/@[a-z0-9][a-z0-9_-]*/g) ?? []).map((m) => m.slice(1)));
  return (
    workers.find((w) => w.name.toLowerCase() === id.toLowerCase()) ??
    workers.find((w) => w.task && (w.task === id || w.task === label)) ??
    workers.find((w) => w.name.toLowerCase() === text || mentioned.has(w.name.toLowerCase()))
  );
}

export const hasPlan = (plan: Plan | undefined): plan is Plan =>
  Boolean(plan && (plan.goal?.title || plan.goal?.line || plan.threads?.length || Object.keys(plan.tasks ?? {}).length));

export function SwarmPlan({
  plan,
  workers,
  onOpenAgent,
}: {
  plan: Plan;
  workers: SwarmWorker[];
  onOpenAgent: (worker: SwarmWorker) => void;
}) {
  const labels = plan.tasks ?? {};
  const threads = (plan.threads ?? []).map((t) => ({ ...t, tasks: t.tasks ?? [] }));
  const placed = new Set(threads.flatMap((t) => t.tasks));
  const loose = Object.keys(labels).filter((id) => !placed.has(id));
  const sections = [
    ...threads,
    ...(loose.length > 0 ? [{ id: '', title: threads.length > 0 ? 'Other tasks' : 'Tasks', goal: undefined, tasks: loose }] : []),
  ];

  return (
    <div className="swarm-scroll swarm-plan">
      {(plan.goal?.title || plan.goal?.line) && (
        <header>
          <h2>{plan.goal.title || plan.goal.line}</h2>
          {plan.goal.title && plan.goal.line && <p>{plan.goal.line}</p>}
        </header>
      )}
      {sections.map((section) => (
        <section key={section.id}>
          <h3>{section.title}</h3>
          {section.goal && <p>{section.goal}</p>}
          <ul>
            {section.tasks.map((id) => {
              const label = labels[id] ?? id;
              const worker = agentForTask(id, label, workers);
              return (
                <li key={id}>
                  {worker ? (
                    <button type="button" title={`Open ${worker.name}: ${statusText(worker)}`} onClick={() => onOpenAgent(worker)}>
                      <StatusBall worker={worker} />
                      <span>{label}</span>
                      <small>{worker.name}</small>
                    </button>
                  ) : (
                    <div>
                      <span className="session-ball is-closed" aria-hidden="true" />
                      <span>{label}</span>
                      <small>Nobody yet</small>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {sections.length === 0 && <p className="panel-hint">The plan has a goal but no tasks yet.</p>}
    </div>
  );
}
