export interface MCPClientEditLayoutProps {
  children: React.ReactNode;
  leftSlot: React.ReactNode;
}

export const MCPClientEditLayout = ({ children, leftSlot }: MCPClientEditLayoutProps) => {
  return (
    <div className="grid h-full grid-cols-[2fr_3fr] overflow-hidden">
      <div className="h-full overflow-hidden border-r border-border">{leftSlot}</div>
      <div className="h-full overflow-y-auto py-4">{children}</div>
    </div>
  );
};
