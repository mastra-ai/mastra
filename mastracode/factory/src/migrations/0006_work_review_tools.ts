import { WORK_REVIEW_TOOLS_MIGRATION } from '../boards/work-migrations.js';
import { boardMigration } from './board-migration.js';

/** Grants Work's PR review the tools a new Work board gives it. Same transform and key as the project load runs. */
export default boardMigration('0006_work_review_tools', WORK_REVIEW_TOOLS_MIGRATION, '0005_review_outcomes');
