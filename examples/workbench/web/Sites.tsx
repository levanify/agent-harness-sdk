import type { Site } from "../server/sites.ts";

export function Sites(props: {
  sites: Site[] | undefined;
  shown: string | undefined;
  onShow(slug: string): void;
}) {
  const { sites, shown, onShow } = props;
  const site = sites?.find(({ slug }) => slug === shown);
  if (!site) {
    return (
      <p className="nothing">
        {sites ? "No sites yet. Ask for one, and its draft appears here." : "Loading"}
      </p>
    );
  }
  const draft = `http://${site.slug}--draft.localhost:5184/`;
  return (
    <>
      <div className="bar">
        <select aria-label="Site" value={site.slug} onChange={({ target }) => onShow(target.value)}>
          {sites?.map(({ slug, name }) => (
            <option key={slug} value={slug}>
              {name}
            </option>
          ))}
        </select>
        <span>
          Draft {site.version}
          {site.live && ", an earlier one is online"}
        </span>
        <a href={draft} target="_blank" rel="noreferrer">
          Open in Sites
        </a>
      </div>
      {/* A new draft is a new page. */}
      <iframe
        key={`${site.slug}@${site.version}`}
        title={site.name}
        src={`http://${site.slug}.localhost:5181/`}
      />
    </>
  );
}
