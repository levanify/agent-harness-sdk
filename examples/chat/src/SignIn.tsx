/** Not a redirect: whoever has just signed out would be signed in again by it. */
export function SignIn({ problem }: { problem?: string }) {
  const here = encodeURIComponent(location.pathname + location.hash);
  return (
    <main className="door">
      <h1>Harness chat</h1>
      {problem && (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      <a className="button main" href={`/access/signin?return=${here}`}>
        Sign in
      </a>
    </main>
  );
}
