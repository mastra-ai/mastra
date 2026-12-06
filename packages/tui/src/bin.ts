#!/usr/bin/env node
import { renderPlatformTUI } from './platform/index';

renderPlatformTUI().then(
  () => process.exit(0),
  error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
