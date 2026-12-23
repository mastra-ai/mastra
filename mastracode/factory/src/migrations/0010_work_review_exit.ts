import { WORK_REVIEW_EXIT_MIGRATION } from '../boards/work-migrations.js';
import { boardMigration } from './board-migration.js';

/** Ends Work's Review with the review it publishes, with an outcome that keeps an author's change request in Review. Same transform and key as the project load runs. */
export default boardMigration('0010_work_review_exit', WORK_REVIEW_EXIT_MIGRATION, '0009_work_phase_icons');
