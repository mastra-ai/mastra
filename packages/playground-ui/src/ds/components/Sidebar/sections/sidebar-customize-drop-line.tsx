/** The line a moving link lands on, as on the dashboards. Takes no space, so the rows never shift. */
export function SidebarCustomizeDropLine() {
  return (
    <div aria-hidden="true" data-drop-line className="relative h-0">
      <div className="pointer-events-none absolute inset-x-0 -top-0.5 h-1 rounded-full bg-info-indicator" />
    </div>
  );
}
