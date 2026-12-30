import type { ReactNode } from 'react';

/** Shared page header: title, one-line description and actions on the right. */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="workspace-page-header page-head">
      <div className="workspace-page-title-group">
        <h2>{title}</h2>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="workspace-page-actions">{actions}</div>}
    </header>
  );
}

/** Quiet empty state: icon, one line, optional action. */
export function EmptyState({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <span className="empty-state-icon" aria-hidden="true">
        {icon}
      </span>
      <div className="empty-state-title">{title}</div>
      {children}
    </div>
  );
}
