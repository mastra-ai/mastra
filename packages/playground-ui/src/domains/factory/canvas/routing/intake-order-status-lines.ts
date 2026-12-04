/** What an intake order's status notice says, line by line: none when there is nothing to say. */
export function intakeOrderStatusLines(
  order: {
    origin: string;
    evaluator: string;
    comparison: { compared: number; differing: number; notRouted: number };
  },
  changed: boolean,
): string[] {
  const { compared, differing, notRouted } = order.comparison;
  const lines: string[] = [];
  if (order.origin === 'derived') lines.push('Worked out from the old route list until someone saves an order.');
  if (compared > 0) {
    const lost = notRouted > 0 ? `, ${notRouted} of them Not routed` : '';
    lines.push(
      differing === 0
        ? `The last ${compared} cards land on the same boards as with the old route list.`
        : `Of the last ${compared} cards, ${differing} would land on another board than with the old route list${lost}.`,
    );
  }
  if (order.evaluator === 'route-list') lines.push('Intake still files cards by the old route list.');
  if (changed) lines.push('Not saved yet. The comparison is for the saved order.');
  return lines;
}
