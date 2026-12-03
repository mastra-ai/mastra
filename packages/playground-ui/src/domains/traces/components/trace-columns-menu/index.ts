import { TraceColumnsMenuCustom } from './trace-columns-menu-custom';
import { TraceColumnsMenuMetadata } from './trace-columns-menu-metadata';
import { TraceColumnsMenuMetadataDialog } from './trace-columns-menu-metadata-dialog';
import { TraceColumnsMenuReset } from './trace-columns-menu-reset';
import { TraceColumnsMenuRoot } from './trace-columns-menu-root';
import { TraceColumnsMenuStandard } from './trace-columns-menu-standard';
import { TraceColumnsMenuUsage } from './trace-columns-menu-usage';

/**
 * The "Columns" picker of a trace-style list, composed from its sections. The root takes the host's column
 * selection and hands every change back whole; each section offers its columns.
 *
 * @example
 * <TraceColumnsMenu
 *   value={columns}
 *   onChange={setColumns}
 *   dialog={withQuery && <TraceColumnsMenu.MetadataDialog keys={metadataKeys} />}
 * >
 *   <TraceColumnsMenu.Standard columns={catalog.standardColumns} />
 *   <TraceColumnsMenu.Usage disabledReason={usageDisabledReason} />
 *   <TraceColumnsMenu.Custom />
 *   <TraceColumnsMenu.Metadata canAdd={withQuery} />
 *   <TraceColumnsMenu.Reset defaults={catalog.defaults} />
 * </TraceColumnsMenu>
 */
export const TraceColumnsMenu = Object.assign(TraceColumnsMenuRoot, {
  Standard: TraceColumnsMenuStandard,
  Usage: TraceColumnsMenuUsage,
  Custom: TraceColumnsMenuCustom,
  Metadata: TraceColumnsMenuMetadata,
  MetadataDialog: TraceColumnsMenuMetadataDialog,
  Reset: TraceColumnsMenuReset,
});

export type { TraceColumnsMenuProps } from './trace-columns-menu-root';
export type { TraceColumnsMenuMetadataDialogProps } from './trace-columns-menu-metadata-dialog';
/** @deprecated Use `ColumnsMenuSkeleton`. */
export { ColumnsMenuSkeleton as TraceColumnsMenuSkeleton } from '../columns-menu/columns-menu';
