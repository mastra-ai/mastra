import { SELF_REVIEW_MIGRATION } from '../boards/work-migrations.js';
import { boardMigration } from './board-migration.js';

/** Carries the project's retired self-review switch into its boards. Same transform and key as the project load runs. */
export default boardMigration('0002_self_review_switch', SELF_REVIEW_MIGRATION, '0001_work_phase_runners');
