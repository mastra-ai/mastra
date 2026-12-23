import { SidebarFooter } from './footer/sidebar-footer';
import { SidebarFooterMeta } from './footer/sidebar-footer-meta';
import { SidebarMeter } from './footer/sidebar-meter';
import { SidebarBadge } from './header/sidebar-badge';
import { SidebarBrand } from './header/sidebar-brand';
import { SidebarCommandHeader } from './header/sidebar-command-header';
import { SidebarHeader } from './header/sidebar-header';
import { SidebarSearchTrigger } from './header/sidebar-search-trigger';
import { SidebarNav } from './nav/sidebar-nav';
import { SidebarNavFold } from './nav/sidebar-nav-fold';
import { SidebarNavFoldAround } from './nav/sidebar-nav-fold-around';
import { SidebarNavGroup } from './nav/sidebar-nav-group';
import { SidebarNavHeader } from './nav/sidebar-nav-header';
import { SidebarNavLabel } from './nav/sidebar-nav-label';
import { SidebarNavAction, SidebarNavLink } from './nav/sidebar-nav-link';
import { SidebarNavList } from './nav/sidebar-nav-list';
import { SidebarNavSection } from './nav/sidebar-nav-section';
import { SidebarNavSeparator } from './nav/sidebar-nav-separator';
import { SidebarNavShowMore } from './nav/sidebar-nav-show-more';
import { SidebarNavViewAll } from './nav/sidebar-nav-view-all';
import { SidebarNavStack } from './nav-stack/sidebar-nav-stack';
import { SidebarMobileTrigger } from './root/sidebar-mobile-trigger';
import { SidebarProvider } from './root/sidebar-provider';
import { SidebarRoot } from './root/sidebar-root';
import { SidebarTrigger } from './root/sidebar-trigger';
import { SidebarSections } from './sections/sidebar-sections';

export const Sidebar = Object.assign(SidebarRoot, {
  Badge: SidebarBadge,
  Brand: SidebarBrand,
  CommandHeader: SidebarCommandHeader,
  Footer: SidebarFooter,
  FooterMeta: SidebarFooterMeta,
  Header: SidebarHeader,
  Meter: SidebarMeter,
  MobileTrigger: SidebarMobileTrigger,
  Nav: SidebarNav,
  NavFold: SidebarNavFold,
  NavFoldAround: SidebarNavFoldAround,
  NavGroup: SidebarNavGroup,
  NavHeader: SidebarNavHeader,
  NavAction: SidebarNavAction,
  NavLabel: SidebarNavLabel,
  NavLink: SidebarNavLink,
  NavList: SidebarNavList,
  NavSection: SidebarNavSection,
  NavSeparator: SidebarNavSeparator,
  NavShowMore: SidebarNavShowMore,
  NavViewAll: SidebarNavViewAll,
  NavStack: SidebarNavStack,
  Provider: SidebarProvider,
  SearchTrigger: SidebarSearchTrigger,
  Sections: SidebarSections,
  Trigger: SidebarTrigger,
});
