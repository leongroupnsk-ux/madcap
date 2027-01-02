import { Injectable, UnauthorizedException } from '@nestjs/common';
import type { Prisma, User } from '@prisma/client';
import type { Request, Response } from 'express';
import { PrismaService } from '../common/prisma.service';
import { newToken, sha256 } from '../common/crypto';
import { config } from '../config';
import { rememberBrowser } from './known-browser';

const DAY_MS = 86_400_000;

@Injectable()
export class SessionService {
  constructor(private readonly prisma: PrismaService) {}

  /** user — каким его прочитали, проверяя пароль и код */
  async create(user: User, req: Request, res: Response): Promise<void> {
    const token = newToken();
    const expiresAt = new Date(Date.now() + config.session.ttlDays * DAY_MS);
    await this.prisma.$transaction(async (tx) => {
      // Пока проверяли прежний пароль, его могли сменить или включить код и закрыть остальные входы: этот появился бы уже после и остался
      const { count } = await tx.user.updateMany({ where: { id: user.id, passwordHash: user.passwordHash, totpEnabledAt: user.totpEnabledAt }, data: { lastActiveAt: new Date() } });
      if (!count) throw new UnauthorizedException({ message: 'Пароль или вход с кодом только что изменили. Войдите ещё раз.' });
      await tx.session.create({
        data: {
          userId: user.id,
          tokenHash: sha256(token),
          expiresAt,
          userAgent: req.headers['user-agent']?.slice(0, 300),
          ip: req.ip,
        },
      });
    });
    res.cookie(config.session.cookieName, token, {
      httpOnly: true,
      secure: config.isProd,
      sameSite: 'lax',
      path: '/',
      expires: expiresAt,
    });
    rememberBrowser(req, res, user);
  }

  /** cookie-parser разбирает значения вида j:{…} в объекты — это не наш токен */
  private token(req: Request): string | null {
    const token: unknown = req.cookies?.[config.session.cookieName];
    return typeof token === 'string' && token ? token : null;
  }

  /** Пользователь по cookie; продлевает lastSeenAt не чаще раза в 10 минут. */
  async resolve(req: Request) {
    const token = this.token(req);
    if (!token) return null;
    const session = await this.prisma.session.findUnique({
      where: { tokenHash: sha256(token) },
      include: { user: true },
    });
    if (!session || session.expiresAt < new Date() || session.user.deletedAt || session.user.blockedAt) return null;
    if (Date.now() - session.lastSeenAt.getTime() > 600_000) {
      const now = new Date();
      // Сначала аккаунт, как при смене пароля: иначе запросы ждали бы друг друга. Сессию в это время могли уже закрыть
      await this.prisma.$transaction([
        this.prisma.user.update({ where: { id: session.userId }, data: { lastActiveAt: now } }),
        this.prisma.session.updateMany({ where: { id: session.id }, data: { lastSeenAt: now } }),
      ]);
    }
    return { session, user: session.user };
  }

  async destroy(req: Request, res: Response): Promise<void> {
    const token = this.token(req);
    if (token) await this.prisma.session.deleteMany({ where: { tokenHash: sha256(token) } });
    res.clearCookie(config.session.cookieName, { path: '/' });
  }

  /** Закрыть все входы, кроме того, из которого пришёл запрос */
  async destroyOthers(tx: Prisma.TransactionClient, userId: string, req: Request): Promise<void> {
    await tx.session.deleteMany({ where: { userId, tokenHash: { not: sha256(this.token(req) ?? '') } } });
  }

  async destroyAllForUser(userId: string): Promise<void> {
    await this.prisma.session.deleteMany({ where: { userId } });
  }
}
