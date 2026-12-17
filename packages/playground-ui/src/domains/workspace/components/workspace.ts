import { WorkspaceActiveFile } from './workspace-active-file';
import { WorkspaceActiveFileContent } from './workspace-active-file-content';
import { WorkspaceActiveFileHeader } from './workspace-active-file-header';
import { WorkspaceAside } from './workspace-aside';
import { WorkspaceAsideBody } from './workspace-aside-body';
import { WorkspaceAsideHeader } from './workspace-aside-header';
import { WorkspaceAsideTitle } from './workspace-aside-title';
import { WorkspaceCreateDirectory } from './workspace-create-directory';
import { WorkspaceEmpty } from './workspace-empty';
import { WorkspaceFileError } from './workspace-file-error';
import { WorkspaceFilePath } from './workspace-file-path';
import { WorkspaceFilePreview } from './workspace-file-preview';
import { WorkspaceFileSkeleton } from './workspace-file-skeleton';
import { WorkspaceImage, WorkspaceImagePlaceholder } from './workspace-image';
import { WorkspacePanes } from './workspace-panes';
import { WorkspaceRoot } from './workspace-root';
import { WorkspaceSearch } from './workspace-search';
import { WorkspaceSearchEmpty } from './workspace-search-empty';
import { WorkspaceSearchError } from './workspace-search-error';
import { WorkspaceSearchResults } from './workspace-search-results';
import { WorkspaceSearchResultsSkeleton } from './workspace-search-results-skeleton';
import { WorkspaceSearchToggle } from './workspace-search-toggle';
import { WorkspaceTree } from './workspace-tree';
import { WorkspaceTreeError } from './workspace-tree-error';
import { WorkspaceTreeSkeleton } from './workspace-tree-skeleton';

/**
 * The workspace file browser as parts: an aside with the tree or the search, beside the open file.
 * The parts never fetch: the host lists folders, reads files and searches, then hands the results in.
 */
export const Workspace = {
  Root: WorkspaceRoot,
  Panes: WorkspacePanes,
  Empty: WorkspaceEmpty,
  Aside: WorkspaceAside,
  AsideHeader: WorkspaceAsideHeader,
  AsideTitle: WorkspaceAsideTitle,
  AsideBody: WorkspaceAsideBody,
  Search: WorkspaceSearch,
  SearchToggle: WorkspaceSearchToggle,
  SearchResults: WorkspaceSearchResults,
  SearchResultsSkeleton: WorkspaceSearchResultsSkeleton,
  SearchEmpty: WorkspaceSearchEmpty,
  SearchError: WorkspaceSearchError,
  CreateDirectory: WorkspaceCreateDirectory,
  Tree: WorkspaceTree,
  TreeSkeleton: WorkspaceTreeSkeleton,
  TreeError: WorkspaceTreeError,
  ActiveFile: WorkspaceActiveFile,
  ActiveFileHeader: WorkspaceActiveFileHeader,
  FilePath: WorkspaceFilePath,
  ActiveFileContent: WorkspaceActiveFileContent,
  FilePreview: WorkspaceFilePreview,
  FileSkeleton: WorkspaceFileSkeleton,
  FileError: WorkspaceFileError,
  Image: WorkspaceImage,
  ImagePlaceholder: WorkspaceImagePlaceholder,
};
