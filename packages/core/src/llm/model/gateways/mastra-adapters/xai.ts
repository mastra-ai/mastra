import { createXai } from '@ai-sdk/xai-v7';
import type { GatewayObject } from '../mastra-native-media.js';
import type { NativeGatewayAdapter } from '../mastra-native-model.js';

export const xaiGatewayAdapter: NativeGatewayAdapter = {
  api: 'responses',
  create: (config, modelId) => createXai(config).responses(modelId),
};

function object(value: unknown): GatewayObject {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Unexpected native SDK message shape.');
  return value as GatewayObject;
}

/** xAI requires reasoning item status; compatible Responses suppliers can omit it. */
export function xaiResponseStatus(value: GatewayObject): GatewayObject {
  const response = (body: GatewayObject, fallback?: string): GatewayObject => {
    const status = typeof body.status === 'string' ? body.status : fallback;
    return Array.isArray(body.output) && status
      ? {
          ...body,
          output: body.output.map(raw => {
            const item = object(raw);
            return item.type === 'reasoning' && item.status == null ? { ...item, status } : item;
          }),
        }
      : body;
  };
  const event = typeof value.type === 'string' ? value.type : '';
  if (value.response && typeof value.response === 'object') {
    const status =
      event === 'response.completed' || event === 'response.done'
        ? 'completed'
        : event === 'response.incomplete'
          ? 'incomplete'
          : event === 'response.created' || event === 'response.in_progress'
            ? 'in_progress'
            : undefined;
    return { ...value, response: response(object(value.response), status) };
  }
  if (value.item && typeof value.item === 'object') {
    const item = object(value.item);
    const status =
      event === 'response.output_item.done'
        ? 'completed'
        : event === 'response.output_item.added'
          ? 'in_progress'
          : undefined;
    if (item.type === 'reasoning' && item.status == null && status) return { ...value, item: { ...item, status } };
  }
  return value.object === 'response' ? response(value) : value;
}
