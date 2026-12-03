import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { create } from "zustand";

export interface MessageRevealRequest {
  /** The timeline list identity key of the thread to scroll. */
  readonly listKey: string;
  readonly messageId: MessageId;
  /** Bumped per click so the same message can be revealed again. */
  readonly nonce: number;
}

interface MessageRevealState {
  readonly request: MessageRevealRequest | null;
  requestMessageReveal: (request: MessageRevealRequest) => void;
}

/**
 * The composer's last-prompt chip and the sidebar's hover card post here; the thread's timeline
 * owns the list ref and scrolls to the message row when a request for its list arrives.
 */
export const useMessageRevealStore = create<MessageRevealState>((set) => ({
  request: null,
  requestMessageReveal: (request) => set({ request }),
}));
