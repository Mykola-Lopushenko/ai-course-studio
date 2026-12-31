import type { Request, Response } from "express";
import { HttpError } from "../../middleware/errorHandler";
import { authProviders, listEnabledProviderNames } from "../../providers/auth/registry";
import { destroySessionByToken, SESSION_COOKIE_NAME, CSRF_COOKIE_NAME } from "./session.service";
import { toPublicUser } from "./identity.service";

export async function listProviders(_req: Request, res: Response) {
  res.json({ providers: listEnabledProviderNames() });
}

function getProviderOrThrow(name: string) {
  const provider = authProviders[name];
  if (!provider) {
    throw new HttpError(404, `Unknown or disabled auth provider: ${name}`);
  }
  return provider;
}

export async function oauthStart(req: Request, res: Response) {
  const provider = getProviderOrThrow(req.params.provider);
  await provider.start(req, res);
}

export async function oauthCallback(req: Request, res: Response) {
  const provider = getProviderOrThrow(req.params.provider);
  if (!provider.callback) {
    throw new HttpError(404, `Provider ${req.params.provider} has no callback step`);
  }
  await provider.callback(req, res);
}

export async function logout(req: Request, res: Response) {
  const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
  if (rawToken) {
    await destroySessionByToken(rawToken);
  }
  res.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
  res.clearCookie(CSRF_COOKIE_NAME, { path: "/" });
  res.status(204).send();
}

export async function me(req: Request, res: Response) {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  res.json({ user: toPublicUser(req.user) });
}
