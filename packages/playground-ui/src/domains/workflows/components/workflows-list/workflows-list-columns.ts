/**
 * A leading fixed expander column (outside the row link), then Name, Description, Running, Pending input and Steps.
 * The Name column's width is FIXED so tree indentation grows inside it (names truncate): expanding nested levels can
 * never widen the columns and shift the table.
 */
export const WORKFLOWS_LIST_COLUMNS = 'auto 24rem minmax(0, 1fr) auto auto auto';
