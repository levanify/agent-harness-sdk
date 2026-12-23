import type { HarnessId, Model } from "@levanify/harness-client";
import { useState } from "react";
import { harnessName } from "./names.ts";

export function Composer(props: {
  models: Model[];
  chosen: Model | undefined;
  previous: HarnessId | undefined;
  running: boolean;
  onModel(id: string): void;
  onSend(text: string): Promise<boolean>;
  onStop(): void;
}) {
  const { models, chosen, previous, running, onModel, onSend, onStop } = props;
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const harnesses = [...new Set(models.map(({ harness }) => harness))];
  const switching = previous !== undefined && chosen !== undefined && chosen.harness !== previous;

  const send = async () => {
    if (!text.trim() || running || sending) return;
    setSending(true);
    if (await onSend(text)) setText("");
    setSending(false);
  };
  return (
    <form
      className="composer"
      data-harness={chosen?.harness}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <textarea
        aria-label="Message"
        placeholder="Write a message"
        rows={3}
        value={text}
        onChange={({ target }) => setText(target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void send();
        }}
      />
      <div className="controls">
        <select
          aria-label="Model"
          value={chosen?.id ?? ""}
          onChange={({ target }) => onModel(target.value)}
        >
          {harnesses.map((harness) => (
            <optgroup key={harness} label={harnessName[harness]}>
              {models
                .filter((model) => model.harness === harness)
                .map(({ id, label }) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        <span className="next">
          {switching && `${harnessName[chosen.harness]} will take over from here.`}
        </span>
        {running ? (
          <button type="button" onClick={onStop}>
            Stop
          </button>
        ) : (
          <button type="submit" className="main" disabled={!text.trim() || sending || !chosen}>
            Send
          </button>
        )}
      </div>
    </form>
  );
}
