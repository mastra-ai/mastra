import { WORK_BUILD_HAND_OFF_MIGRATION } from '../boards/work-migrations.js';
import { boardMigration } from './board-migration.js';

/** Grants Work's Building the hand-off tool beside the create tool. Same transform and key as the project load runs. */
export default boardMigration('0007_work_build_hand_off', WORK_BUILD_HAND_OFF_MIGRATION, '0006_work_review_tools');
