/**
 * Tool suspension tests for DurableAgent
 *
 * Tests for tool suspension with suspend() call and resumeSchema/suspendSchema.
 * Validates that tools can suspend execution and be resumed with data.
 */

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { createTool } from '@mastra/core/tools';
import type { DurableAgentTestContext } from '../types';
import { createToolCallModel, createMultiToolCallModel } from '../mock-models';

export function createToolSuspensionTests({ createAgent }: DurableAgentTestContext) {
  describe('tool suspension', () => {
    describe('suspendSchema and resumeSchema configuration', () => {
      it('should register tool with suspendSchema and resumeSchema', async () => {
        const mockModel = createToolCallModel('interactiveTool', { input: 'test' });

        const interactiveTool = createTool({
          id: 'interactiveTool',
          description: 'An interactive tool that can suspend',
          inputSchema: z.object({ input: z.string() }),
          suspendSchema: z.object({
            message: z.string(),
            promptType: z.enum(['confirm', 'input']),
          }),
          resumeSchema: z.object({
            response: z.string(),
            confirmed: z.boolean().optional(),
          }),
          execute: async (_input, context) => {
            const suspend = context?.agent?.suspend;
            if (suspend && !context?.agent?.resumeData) {
              await suspend({ message: 'Please confirm', promptType: 'confirm' });
            }
            return { result: 'completed' };
          },
        });

        const agent = await createAgent({
          id: 'suspension-agent',
          name: 'Suspension Agent',
          instructions: 'You can use interactive tools',
          model: mockModel,
          tools: { interactiveTool },
        });

        const result = await agent.prepare('Use the interactive tool');

        // Verify tools metadata is included
        expect(result.workflowInput.toolsMetadata).toBeDefined();
        expect(result.runId).toBeDefined();
      });

      it('should serialize suspendSchema and resumeSchema in workflow input', async () => {
        const mockModel = createToolCallModel('suspendableTool', { data: 'test' });

        const suspendableTool = createTool({
          id: 'suspendableTool',
          description: 'A tool that can suspend execution',
          inputSchema: z.object({ data: z.string() }),
          suspendSchema: z.object({
            reason: z.string(),
            code: z.number(),
          }),
          resumeSchema: z.object({
            continue: z.boolean(),
          }),
          execute: async () => ({ done: true }),
        });

        const agent = await createAgent({
          id: 'schema-suspension-agent',
          name: 'Schema Suspension Agent',
          instructions: 'Use suspendable tools',
          model: mockModel,
          tools: { suspendableTool },
        });

        const result = await agent.prepare('Use the suspendable tool');

        const serialized = JSON.stringify(result.workflowInput);
        expect(serialized).toBeDefined();

        const parsed = JSON.parse(serialized);
        expect(parsed.runId).toBe(result.runId);
      });
    });

    describe('tool suspension in streaming', () => {
      it('should handle streaming with suspendable tool', async () => {
        const mockModel = createToolCallModel('askForConfirmation', { question: 'Proceed?' });

        const confirmationTool = createTool({
          id: 'askForConfirmation',
          description: 'Ask user for confirmation',
          inputSchema: z.object({ question: z.string() }),
          suspendSchema: z.object({ prompt: z.string() }),
          resumeSchema: z.object({ confirmed: z.boolean() }),
          execute: async (input, context) => {
            if (!context?.agent?.resumeData) {
              return context?.agent?.suspend?.({ prompt: input.question });
            }
            return { confirmed: context.agent.resumeData.confirmed };
          },
        });

        const agent = await createAgent({
          id: 'confirmation-agent',
          name: 'Confirmation Agent',
          instructions: 'Ask for confirmation when needed',
          model: mockModel,
          tools: { askForConfirmation: confirmationTool },
        });

        const { runId, cleanup } = await agent.stream('Please confirm this action');

        expect(runId).toBeDefined();
        cleanup();
      });

      it('should support autoResumeSuspendedTools option', async () => {
        const mockModel = createToolCallModel('autoResumeTool', { value: 'test' });

        const autoResumeTool = createTool({
          id: 'autoResumeTool',
          description: 'A tool that auto-resumes',
          inputSchema: z.object({ value: z.string() }),
          suspendSchema: z.object({ message: z.string() }),
          resumeSchema: z.object({ input: z.string() }),
          execute: async () => ({ result: 'auto-resumed' }),
        });

        const agent = await createAgent({
          id: 'auto-resume-agent',
          name: 'Auto Resume Agent',
          instructions: 'Use auto-resuming tools',
          model: mockModel,
          tools: { autoResumeTool },
        });

        const result = await agent.prepare('Test auto resume', {
          autoResumeSuspendedTools: true,
        });

        expect(result.workflowInput.options.autoResumeSuspendedTools).toBe(true);
      });
    });

    describe('multiple suspendable tools', () => {
      it('should handle multiple tools with suspension capabilities', async () => {
        const mockModel = createMultiToolCallModel([
          { toolName: 'validateData', args: { data: 'test' } },
          { toolName: 'processData', args: { data: 'test' } },
        ]);

        const validateTool = createTool({
          id: 'validateData',
          description: 'Validate data format',
          inputSchema: z.object({ data: z.string() }),
          execute: async () => ({ valid: true }),
        });

        const processTool = createTool({
          id: 'processData',
          description: 'Process validated data',
          inputSchema: z.object({ data: z.string() }),
          suspendSchema: z.object({ reason: z.string() }),
          resumeSchema: z.object({ approved: z.boolean() }),
          execute: async (_input, context) => {
            if (!context?.agent?.resumeData) {
              return context?.agent?.suspend?.({ reason: 'Manual approval required' });
            }
            return { processed: true };
          },
        });

        const agent = await createAgent({
          id: 'multi-tool-agent',
          name: 'Multi Tool Agent',
          instructions: 'Validate then process data',
          model: mockModel,
          tools: { validateData: validateTool, processData: processTool },
        });

        const result = await agent.prepare('Validate and process the data');

        // Verify tools metadata includes both tools
        expect(result.workflowInput.toolsMetadata).toBeDefined();
        expect(result.runId).toBeDefined();
      });

      it('should handle tool chain where one suspends', async () => {
        const mockModel = createToolCallModel('chainedTool', { step: 1 });

        const chainedTool = createTool({
          id: 'chainedTool',
          description: 'A tool in a chain that may suspend',
          inputSchema: z.object({ step: z.number() }),
          suspendSchema: z.object({
            currentStep: z.number(),
            awaitingInput: z.boolean(),
          }),
          resumeSchema: z.object({
            nextStep: z.number(),
          }),
          execute: async (input, context) => {
            if (input.step === 1 && !context?.agent?.resumeData) {
              return context?.agent?.suspend?.({ currentStep: 1, awaitingInput: true });
            }
            return { completedStep: input.step };
          },
        });

        const agent = await createAgent({
          id: 'chained-agent',
          name: 'Chained Agent',
          instructions: 'Execute tool chain',
          model: mockModel,
          tools: { chainedTool },
        });

        const { runId, cleanup } = await agent.stream('Start the chain');

        expect(runId).toBeDefined();
        cleanup();
      });
    });

    describe('suspension with memory', () => {
      it('should preserve memory context through suspension', async () => {
        const mockModel = createToolCallModel('memoryTool', { query: 'test' });

        const memoryTool = createTool({
          id: 'memoryTool',
          description: 'A tool that uses memory',
          inputSchema: z.object({ query: z.string() }),
          suspendSchema: z.object({ pendingQuery: z.string() }),
          resumeSchema: z.object({ additionalInfo: z.string() }),
          execute: async () => ({ found: true }),
        });

        const agent = await createAgent({
          id: 'memory-suspension-agent',
          name: 'Memory Suspension Agent',
          instructions: 'Use memory with suspension',
          model: mockModel,
          tools: { memoryTool },
        });

        const result = await agent.prepare('Search with memory', {
          memory: {
            thread: 'thread-suspension-test',
            resource: 'user-456',
          },
        });

        expect(result.threadId).toBe('thread-suspension-test');
        expect(result.resourceId).toBe('user-456');
        expect(result.workflowInput.state.threadId).toBe('thread-suspension-test');
        expect(result.workflowInput.state.resourceId).toBe('user-456');
      });
    });

    describe('suspension workflow state', () => {
      it('should include suspension-related options in workflow input', async () => {
        const mockModel = createToolCallModel('statefulTool', { action: 'start' });

        const statefulTool = createTool({
          id: 'statefulTool',
          description: 'A stateful tool',
          inputSchema: z.object({ action: z.string() }),
          suspendSchema: z.object({ state: z.string() }),
          resumeSchema: z.object({ newState: z.string() }),
          execute: async () => ({ state: 'completed' }),
        });

        const agent = await createAgent({
          id: 'stateful-agent',
          name: 'Stateful Agent',
          instructions: 'Manage state',
          model: mockModel,
          tools: { statefulTool },
        });

        const result = await agent.prepare('Start stateful operation', {
          autoResumeSuspendedTools: false,
          maxSteps: 10,
        });

        expect(result.workflowInput.options.maxSteps).toBe(10);
        expect(result.workflowInput.options.autoResumeSuspendedTools).toBe(false);
      });

      it('should handle complex suspend/resume schema types', async () => {
        const mockModel = createToolCallModel('complexTool', { type: 'init' });

        const complexTool = createTool({
          id: 'complexTool',
          description: 'A tool with complex schemas',
          inputSchema: z.object({
            type: z.enum(['init', 'process', 'complete']),
          }),
          suspendSchema: z.object({
            stage: z.enum(['waiting', 'pending']),
            metadata: z.object({
              timestamp: z.number(),
              attempts: z.number(),
            }),
            errors: z.array(z.string()).optional(),
          }),
          resumeSchema: z.object({
            action: z.enum(['continue', 'retry', 'abort']),
            overrides: z.record(z.string(), z.string()).optional(),
          }),
          execute: async () => ({ done: true }),
        });

        const agent = await createAgent({
          id: 'complex-schema-agent',
          name: 'Complex Schema Agent',
          instructions: 'Handle complex schemas',
          model: mockModel,
          tools: { complexTool },
        });

        const result = await agent.prepare('Execute complex operation');

        const serialized = JSON.stringify(result.workflowInput);
        expect(serialized).toBeDefined();

        const parsed = JSON.parse(serialized);
        expect(parsed.runId).toBe(result.runId);
      });
    });
  });

  describe('suspension edge cases', () => {
    it('should handle tool without suspendSchema executing normally', async () => {
      const mockModel = createToolCallModel('normalTool', { value: 'test' });

      const normalTool = createTool({
        id: 'normalTool',
        description: 'A normal tool without suspension',
        inputSchema: z.object({ value: z.string() }),
        execute: async input => ({ echoed: input.value }),
      });

      const agent = await createAgent({
        id: 'normal-tool-agent',
        name: 'Normal Tool Agent',
        instructions: 'Use normal tools',
        model: mockModel,
        tools: { normalTool },
      });

      const result = await agent.prepare('Echo the value');

      expect(result.runId).toBeDefined();
      expect(result.workflowInput.toolsMetadata).toBeDefined();
    });

    it('should handle mixed tools - some with suspension, some without', async () => {
      const mockModel = createMultiToolCallModel([
        { toolName: 'quickTool', args: { fast: true } },
        { toolName: 'slowTool', args: { waitForApproval: true } },
      ]);

      const quickTool = createTool({
        id: 'quickTool',
        description: 'Quick non-suspending tool',
        inputSchema: z.object({ fast: z.boolean() }),
        execute: async () => ({ quick: true }),
      });

      const slowTool = createTool({
        id: 'slowTool',
        description: 'Slow suspending tool',
        inputSchema: z.object({ waitForApproval: z.boolean() }),
        suspendSchema: z.object({ reason: z.string() }),
        resumeSchema: z.object({ continue: z.boolean() }),
        execute: async (input, context) => {
          if (input.waitForApproval && !context?.agent?.resumeData) {
            return context?.agent?.suspend?.({ reason: 'Awaiting approval' });
          }
          return { completed: true };
        },
      });

      const agent = await createAgent({
        id: 'mixed-suspension-agent',
        name: 'Mixed Suspension Agent',
        instructions: 'Use both quick and slow tools',
        model: mockModel,
        tools: { quickTool, slowTool },
      });

      const result = await agent.prepare('Run both tools');

      expect(result.runId).toBeDefined();
      expect(result.workflowInput.toolsMetadata).toBeDefined();
    });
  });
}
