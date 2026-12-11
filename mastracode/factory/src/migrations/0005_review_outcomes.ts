import { REVIEW_OUTCOMES_MIGRATION } from '../boards/work-migrations.js';
import { boardMigration } from './board-migration.js';

/** Ends reviews with board outcomes instead of review tools on every board. Same transform and key as the project load runs. */
export default boardMigration('0005_review_outcomes', REVIEW_OUTCOMES_MIGRATION, '0004_work_phase_outcomes');
