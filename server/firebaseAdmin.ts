import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response, NextFunction } from 'express';
import { initializeApp, getApps, getApp } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseConfig(): FirebaseAppletConfig {
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  const raw = fs.readFileSync(configPath, 'utf8');
  return JSON.parse(raw) as FirebaseAppletConfig;
}

const firebaseConfig = loadFirebaseConfig();

const adminApp = getApps().length
  ? getApp()
  : initializeApp({
      projectId: firebaseConfig.projectId,
    });

export const adminAuth = getAuth(adminApp);
export const adminDb =
  firebaseConfig.firestoreDatabaseId && firebaseConfig.firestoreDatabaseId !== '(default)'
    ? getFirestore(adminApp, firebaseConfig.firestoreDatabaseId)
    : getFirestore(adminApp);

export function getConfiguredAdminEmail(): string | null {
  const raw = process.env['ADMIN_EMAIL']?.trim();
  return raw ? raw.toLowerCase() : null;
}

export function isVerifiedAdminToken(decoded: DecodedIdToken): boolean {
  const adminEmail = getConfiguredAdminEmail();
  if (!adminEmail) return false;
  return Boolean(
    decoded.email_verified === true &&
      decoded.email &&
      decoded.email.toLowerCase() === adminEmail,
  );
}

export interface AuthenticatedRequest extends Request {
  user?: {
    uid: string;
    email: string;
    emailVerified: boolean;
    displayName: string;
    isAdmin: boolean;
  };
}

export async function requireFirebaseAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Sesión requerida. Inicia sesión para continuar.' });
      return;
    }
    const idToken = authHeader.slice('Bearer '.length).trim();
    if (!idToken) {
      res.status(401).json({ error: 'Token de sesión inválido.' });
      return;
    }
    const decoded = await adminAuth.verifyIdToken(idToken);
    req.user = {
      uid: decoded.uid,
      email: decoded.email || '',
      emailVerified: decoded.email_verified === true,
      displayName:
        (typeof decoded.name === 'string' && decoded.name.trim()) ||
        (decoded.email ? decoded.email.split('@')[0] : 'Usuario'),
      isAdmin: isVerifiedAdminToken(decoded),
    };
    next();
  } catch (err) {
    console.error('Auth verification error:', err);
    res.status(401).json({ error: 'Tu sesión expiró o no es válida. Vuelve a iniciar sesión.' });
  }
}

export async function requireAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Sesión requerida.' });
    return;
  }
  if (!getConfiguredAdminEmail()) {
    res.status(503).json({ error: 'Falta configurar ADMIN_EMAIL en el servidor.' });
    return;
  }
  if (!req.user.isAdmin) {
    res.status(403).json({ error: 'Acceso restringido al administrador verificado.' });
    return;
  }
  next();
}

export async function ensureUserProfile(user: {
  uid: string;
  email: string;
  displayName: string;
  isAdmin: boolean;
}): Promise<FirebaseFirestore.DocumentData> {
  const userRef = adminDb.collection('users').doc(user.uid);
  const adminMarkerRef = adminDb.collection('admins').doc(user.uid);

  const snap = await userRef.get();
  const nowTs = FieldValue.serverTimestamp();

  if (user.isAdmin) {
    await adminMarkerRef.set(
      {
        email: user.email.toLowerCase(),
        updatedAt: nowTs,
      },
      { merge: true },
    );
  } else {
    const markerSnap = await adminMarkerRef.get();
    if (markerSnap.exists) {
      await adminMarkerRef.delete();
    }
  }

  if (!snap.exists) {
    const initialDoc = {
      uid: user.uid,
      email: user.email,
      displayName: user.displayName.slice(0, 100),
      plan: user.isAdmin ? 'premium' : 'free',
      premiumUntil: null,
      isAdmin: user.isAdmin,
      dailyUsed: 0,
      dailyResetAt: null,
      weeklyUsed: 0,
      weeklyResetAt: null,
      telegramLinked: false,
      telegramUsername: null,
      msConnected: false,
      msAccountEmail: null,
      createdAt: nowTs,
      updatedAt: nowTs,
    };
    await userRef.set(initialDoc);
    const createdSnap = await userRef.get();
    return createdSnap.data() || initialDoc;
  }

  const data = snap.data() || {};
  const updates: Record<string, unknown> = {};
  if (Boolean(data['isAdmin']) !== user.isAdmin) {
    updates['isAdmin'] = user.isAdmin;
    if (user.isAdmin) {
      updates['plan'] = 'premium';
    }
  }
  if (user.isAdmin && data['plan'] !== 'premium') {
    updates['plan'] = 'premium';
  }
  if (!user.isAdmin && data['plan'] === 'premium' && data['premiumUntil']) {
    const exp = Date.parse(String(data['premiumUntil']));
    if (!Number.isNaN(exp) && exp <= Date.now()) {
      updates['plan'] = 'free';
      updates['premiumUntil'] = null;
    }
  }
  // Self-heal permanent Telegram link if telegramChats still links this account
  if (!data['telegramLinked']) {
    const linkedChats = await adminDb
      .collection('telegramChats')
      .where('userId', '==', user.uid)
      .limit(1)
      .get();
    if (!linkedChats.empty) {
      const chatDoc = linkedChats.docs[0].data();
      updates['telegramLinked'] = true;
      if (typeof chatDoc['username'] === 'string' && chatDoc['username']) {
        updates['telegramUsername'] = chatDoc['username'];
      }
    }
  }
  if (Object.keys(updates).length > 0) {
    updates['updatedAt'] = nowTs;
    await userRef.update(updates);
    const updatedSnap = await userRef.get();
    return updatedSnap.data() || { ...data, ...updates };
  }

  return data;
}

export function isFirestorePermissionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('PERMISSION_DENIED') || msg.includes('7 PERMISSION_DENIED');
}
