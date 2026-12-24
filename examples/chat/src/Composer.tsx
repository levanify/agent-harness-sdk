import { type HarnessId, type Image, imageFrom, type Model } from "@levanify/harness-client";
import { useState } from "react";
import { harnessName } from "./names.ts";

const MAX_IMAGES = 5;

export function Composer(props: {
  models: readonly Model[];
  chosen: Model | undefined;
  previous: HarnessId | undefined;
  running: boolean;
  onModel(id: string): void;
  onSend(text: string, images: Image[]): Promise<boolean>;
  onProblem(message: string): void;
  onStop(): void;
}) {
  const { models, chosen, previous, running, onModel, onSend, onProblem, onStop } = props;
  const [text, setText] = useState("");
  const [images, setImages] = useState<Image[]>([]);
  const [sending, setSending] = useState(false);
  const harnesses = [...new Set(models.map(({ harness }) => harness))];
  const switching = previous !== undefined && chosen !== undefined && chosen.harness !== previous;

  const empty = !text.trim() && images.length === 0;
  const send = async () => {
    if (empty || running || sending) return;
    setSending(true);
    if (await onSend(text, images)) {
      setText("");
      setImages([]);
    }
    setSending(false);
  };
  const attach = async (files: Iterable<File>) => {
    try {
      const added = await Promise.all([...files].map(imageFrom));
      if (images.length + added.length > MAX_IMAGES)
        onProblem(`A message can have ${MAX_IMAGES} images.`);
      setImages((current) => [...current, ...added].slice(0, MAX_IMAGES));
    } catch (error) {
      onProblem((error as Error).message);
    }
  };
  return (
    <form
      className="composer"
      data-harness={chosen?.harness}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        void attach(event.dataTransfer.files);
      }}
      onPaste={({ clipboardData: { files } }) => void (files.length > 0 && attach(files))}
    >
      {images.length > 0 && (
        <ul className="pictures">
          {images.map(({ mediaType, data }, index) => (
            <li key={data.slice(-60) + String(index)}>
              <img src={`data:${mediaType};base64,${data}`} alt={`Attached ${index + 1}`} />
              <button
                type="button"
                aria-label={`Remove image ${index + 1}`}
                onClick={() => setImages(images.filter((_, other) => other !== index))}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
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
        <label className="attach">
          Add image
          <input
            type="file"
            accept="image/*"
            multiple
            onChange={({ target }) => {
              void attach([...(target.files ?? [])]);
              target.value = "";
            }}
          />
        </label>
        <span className="next">
          {switching && `${harnessName[chosen.harness]} will take over from here.`}
        </span>
        {running ? (
          <button type="button" onClick={onStop}>
            Stop
          </button>
        ) : (
          <button type="submit" className="main" disabled={empty || sending || !chosen}>
            Send
          </button>
        )}
      </div>
    </form>
  );
}
