import type { MastraBrowser } from '@mastra/core/browser';

/**
 * Status message sent to connected viewers.
 * Indicates the current state of the browser stream.
 */
export interface StatusMessage {
  status: 'connected' | 'browser_starting' | 'streaming' | 'browser_closed';
}

/**
 * Error message sent to connected viewers when something goes wrong.
 */
export interface ErrorMessage {
  error: 'browser_crashed' | 'screencast_failed' | 'auth_failed';
  message: string;
}

/**
 * Configuration for the browser stream WebSocket setup.
 */
export interface BrowserStreamConfig {
  /**
   * Function to retrieve the BrowserToolset for a given agent ID.
   * Returns undefined if no browser is available for this agent.
   */
  getToolset: (agentId: string) => MastraBrowser | undefined | Promise<MastraBrowser | undefined>;
  /**
   * API route prefix for HTTP endpoints (probe and close). Defaults to `/api`.
   * Should match the prefix the rest of the server is mounted under so clients
   * configured with a non-default `apiPrefix` can reach these routes.
   *
   * The WebSocket upgrade path (`/browser/:agentId/stream`) is not affected by
   * this prefix.
   */
  apiPrefix?: string;
}

/**
 * Mouse input message from client to server.
 * Client sends these when user interacts with the live view frame.
 */
export interface MouseInputMessage {
  type: 'mouse';
  /** CDP mouse event type */
  eventType: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
  /** X coordinate in browser viewport pixels */
  x: number;
  /** Y coordinate in browser viewport pixels */
  y: number;
  /** Mouse button */
  button?: 'left' | 'right' | 'middle' | 'none';
  /** Click count (1 for single, 2 for double) */
  clickCount?: number;
  /** Horizontal scroll delta (for mouseWheel) */
  deltaX?: number;
  /** Vertical scroll delta (for mouseWheel) */
  deltaY?: number;
  /** CDP modifier bitmask (1=Alt, 2=Ctrl, 4=Meta, 8=Shift) */
  modifiers?: number;
}

/**
 * Keyboard input message from client to server.
 * Client sends these when user types in the live view.
 */
export interface KeyboardInputMessage {
  type: 'keyboard';
  /** CDP keyboard event type */
  eventType: 'keyDown' | 'keyUp' | 'char';
  /** Key value (e.g., 'a', 'Enter', 'ArrowLeft') */
  key?: string;
  /** Physical key code (e.g., 'KeyA', 'Enter') */
  code?: string;
  /** Text to insert (for printable characters in 'char' events) */
  text?: string;
  /** CDP modifier bitmask (1=Alt, 2=Ctrl, 4=Meta, 8=Shift) */
  modifiers?: number;
}

/**
 * Union type for all client-to-server input messages.
 * Discriminated by the `type` field.
 */
export type ClientInputMessage = MouseInputMessage | KeyboardInputMessage;

/**
 * Viewport metadata message sent from server to client.
 * Sent on stream start and when viewport dimensions change.
 * Client uses this to map click coordinates from scaled frame to browser viewport.
 */
export interface ViewportMessage {
  viewport: {
    width: number;
    height: number;
  };
}

/**
 * Framework-agnostic WebSocket interface for browser streaming.
 * Server adapters implement this to wrap their framework's WebSocket.
 */
export interface BrowserStreamWebSocket {
  /** Send a string message to the client */
  send(data: string): void;
}

/**
 * Result from setting up browser streaming.
 */
export interface BrowserStreamResult {
  /** The viewer registry managing connections */
  registry: ViewerRegistryLike;
  /**
   * Function to inject WebSocket support into the server.
   * Called after server.listen() to attach WebSocket upgrade handling to the running server.
   */
  injectWebSocket?: (server: unknown) => void;
}

/**
 * Minimal interface for ViewerRegistry that adapters interact with.
 */
export interface ViewerRegistryLike {
  addViewer(
    viewerKey: string,
    ws: BrowserStreamWebSocket,
    getToolset: BrowserStreamConfig['getToolset'],
    agentId?: string,
    threadId?: string,
  ): Promise<void>;
  removeViewer(viewerKey: string, ws: BrowserStreamWebSocket): Promise<void>;
  closeBrowserSession(viewerKey: string): Promise<void>;
}
