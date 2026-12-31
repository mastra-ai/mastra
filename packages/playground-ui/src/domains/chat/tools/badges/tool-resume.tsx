import { ToolResumeAnswer } from './tool-resume-answer';
import { ToolResumeQuestion } from './tool-resume-question';
import { ToolResumeRoot } from './tool-resume-root';

/**
 * Answering a suspended tool call inside its card:
 * `<ToolResume tool="…"><ToolResume.Question payload={…} /><ToolResume.Answer schema={…} onResume={…} /></ToolResume>`.
 */
export const ToolResume = Object.assign(ToolResumeRoot, { Question: ToolResumeQuestion, Answer: ToolResumeAnswer });
export type { ToolResumeRootProps as ToolResumeProps } from './tool-resume-root';
export type { ToolResumeQuestionProps } from './tool-resume-question';
export type { ToolResumeAnswerProps } from './tool-resume-answer';
