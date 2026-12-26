/// <reference types="vite/client" />

declare module "*.css";

interface KeynameTokens {
  token: string;
  refreshToken: string;
  record: { userEmail: string; subject: string; expiresAt: number | null };
}

interface Window {
  Keyname: {
    ready: Promise<KeynameTokens | null>;
    signIn(options: { mode: "modal"; callbackUri: string }): Promise<KeynameTokens | null>;
    getAccessToken(options?: { minValidityMs?: number }): Promise<string | null>;
    onAuthChange(
      listener: (event: { authenticated: boolean; record?: { subject: string } | null }) => void,
    ): () => void;
    signOut(): Promise<void>;
  };
}
