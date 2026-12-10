// The gateway's /ws, through the Vite proxy. First message: {"type":"auth","token"}; the gateway answers
// {"type":"ready"} or closes (4401 bad token, 4408 too slow). After that it only pushes transfer events.
// On any other close it reconnects after a fixed 2 s while the session lasts.
import { useEffect, useRef, useState } from "react";
import { applyEvent, closeReason, parseTransfer, type FeedEntry } from "./feed";

export type SocketState = { status: "connecting" | "ready" | "closed"; detail?: string };

export function useFeed(token: string | null, onUnauthorized: () => void, onActivity: () => void) {
  const [socket, setSocket] = useState<SocketState>({ status: "closed" });
  const [feed, setFeed] = useState<FeedEntry[]>([]);
  const callbacks = useRef({ onUnauthorized, onActivity });
  callbacks.current = { onUnauthorized, onActivity };

  useEffect(() => {
    setFeed([]); // a new session (or none) starts with an empty feed: no transfers of the previous account
    if (!token) {
      setSocket({ status: "closed" });
      return;
    }
    let ws: WebSocket | null = null;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const open = () => {
      setSocket({ status: "connecting" });
      ws = new WebSocket(`${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/ws`);
      ws.onopen = () => ws?.send(JSON.stringify({ type: "auth", token }));
      ws.onmessage = (message) => {
        const event = parseTransfer(message.data);
        if (event) {
          setFeed((current) => applyEvent(current, event, Date.now()));
          callbacks.current.onActivity();
          return;
        }
        try {
          if (JSON.parse(String(message.data))?.type === "ready") {
            setSocket({ status: "ready" });
            callbacks.current.onActivity(); // pushes may have been missed while disconnected: re-read the snapshot
          }
        } catch {
          // not JSON: ignored, as the gateway never sends that
        }
      };
      ws.onclose = (event) => {
        if (stopped) return;
        setSocket({ status: "closed", detail: closeReason(event.code) });
        if (event.code === 4401) {
          callbacks.current.onUnauthorized();
          return;
        }
        retry = setTimeout(open, 2_000);
      };
    };
    open();
    return () => {
      stopped = true;
      clearTimeout(retry);
      ws?.close(1000);
    };
  }, [token]);

  return { socket, feed };
}
