import { WORK_PHASE_RUNNERS_MIGRATION } from '../boards/work-migrations.js';
import { boardMigration } from './board-migration.js';

/** Gives Factory's stored Work board the phase runners, exit tools and automatic starts of the current seed. Same transform and key as the project load runs. */
export default boardMigration('0001_work_phase_runners', WORK_PHASE_RUNNERS_MIGRATION);
