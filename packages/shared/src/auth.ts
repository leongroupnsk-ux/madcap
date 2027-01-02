import { z } from './zod.js';

export const PASSWORD_MIN = 8;

export const emailSchema = z.string().trim().toLowerCase().email('Введите корректный email').max(254);
export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN, `Не менее ${PASSWORD_MIN} символов`)
  .max(128, 'Не более 128 символов');

export const registerSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
    passwordRepeat: z.string(),
    acceptTerms: z.literal(true, { error: 'Нужно согласие с политикой и офертой' }),
  })
  .refine((v) => v.password === v.passwordRepeat, { path: ['passwordRepeat'], message: 'Пароли не совпадают' });
export type RegisterInput = z.infer<typeof registerSchema>;

/** Код из приложения, если в аккаунте включён вход с кодом: без него ответ — totp_required, и форма показывает поле */
const loginCode = z.string().trim().optional();

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Введите пароль'),
  totp: loginCode,
});
export type LoginInput = z.infer<typeof loginSchema>;

export const forgotPasswordSchema = z.object({ email: emailSchema });

export const resetPasswordSchema = z
  .object({ token: z.string().min(20), password: passwordSchema, passwordRepeat: z.string(), totp: loginCode })
  .refine((v) => v.password === v.passwordRepeat, { path: ['passwordRepeat'], message: 'Пароли не совпадают' });
export type NewPasswordInput = z.infer<typeof resetPasswordSchema>;

export const verifyEmailSchema = z.object({ token: z.string().min(20) });

/** Принятие приглашения поставщика: установка пароля по ссылке из письма. */
export const acceptInviteSchema = resetPasswordSchema;

/** Включение кода входа: привязать вход к телефону может только тот, кто знает пароль */
export const totpSetupSchema = z.object({ password: z.string().min(1, 'Введите пароль') });
export const totpCodeSchema = z.object({ code: z.string().trim().regex(/^\d{6}$/, 'Введите 6 цифр из приложения') });

/** Подтверждение важного действия: пароль и код приходят вместе с самим действием. Приложения показывают код с пробелом — «123 456» */
export const stepUpSchema = z.object({
  password: z.string().min(1, 'Введите пароль'),
  code: z.string().transform((v) => v.replace(/\s/g, '')).pipe(z.string().regex(/^\d{6}$/, 'Введите 6 цифр из приложения')),
});
export type StepUpInput = z.infer<typeof stepUpSchema>;
