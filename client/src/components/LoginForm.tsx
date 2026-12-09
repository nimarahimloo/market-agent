import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { trpc } from "@/lib/trpc";
import { COOKIE_NAME } from "@shared/const";
import { LogIn } from "lucide-react";
import { FormEvent, useState } from "react";

// The session token is also kept in sessionStorage, in the same shape the tRPC
// client reads for its Authorization header, so requests still authenticate when
// a browser or webview drops the httpOnly cookie.
const SESSION_STORAGE_KEY = "manus-cookie";

export function LoginForm() {
  const utils = trpc.useUtils();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  const login = trpc.auth.login.useMutation({
    onSuccess: async result => {
      try {
        sessionStorage.setItem(
          SESSION_STORAGE_KEY,
          `${COOKIE_NAME}=${result.sessionToken}`
        );
      } catch {
        // Storage unavailable: the cookie alone carries the session.
      }
      await utils.auth.me.invalidate();
    },
    onError: err => setError(err.message || "Sign-in failed. Try again."),
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    login.mutate({ username: username.trim(), password });
  };

  return (
    <form className="auth-form" onSubmit={submit}>
      <label>
        <span>Username</span>
        <Input
          name="username"
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          value={username}
          onChange={event => setUsername(event.target.value)}
          disabled={login.isPending}
        />
      </label>
      <label>
        <span>Password</span>
        <Input
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={event => setPassword(event.target.value)}
          disabled={login.isPending}
        />
      </label>
      <Button
        type="submit"
        size="lg"
        disabled={login.isPending || !username.trim() || !password}
      >
        {login.isPending ? "Signing in…" : "Sign in"} <LogIn />
      </Button>
      {error ? (
        <p role="alert" className="auth-error">
          {error}
        </p>
      ) : null}
    </form>
  );
}
