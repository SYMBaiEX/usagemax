import type { ReactNode } from "react";
import styles from "./workspace.module.css";

export function WorkspacePageHeader({ title, description, action, id }: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  id?: string;
}) {
  return (
    <header className={styles.pageHeader}>
      <div>
        <h2 id={id}>{title}</h2>
        {description && <p>{description}</p>}
      </div>
      {action && <div className={styles.pageHeaderActions}>{action}</div>}
    </header>
  );
}
