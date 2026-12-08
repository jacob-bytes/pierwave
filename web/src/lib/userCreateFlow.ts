/** 创建用户时可选绑定套餐；第二步失败必须让调用方知道「用户已经创建」。 */
export interface CreatedUserIdentity {
  id: string;
  username: string;
}

/** 用户已创建、套餐绑定失败：保留失败原因，交给界面明确提示。 */
export class UserCreatedBindFailedError extends Error {
  readonly user: CreatedUserIdentity;

  constructor(user: CreatedUserIdentity, cause: unknown) {
    super("user created but package binding failed");
    this.name = "UserCreatedBindFailedError";
    this.user = user;
    this.cause = cause;
  }
}

/**
 * 提交顺序：先创建用户，再（仅在选了套餐时）绑定套餐。
 *
 * 第一步失败原样抛出；第二步失败包成 `UserCreatedBindFailedError`，
 * 让界面能提示「用户已创建但套餐未绑定」，而不是笼统的保存失败。
 */
export async function createUserWithOptionalPackage<
  TUser extends CreatedUserIdentity,
>({
  packageId,
  create,
  bind,
}: {
  packageId: string;
  create: () => Promise<TUser>;
  bind: (userId: string, packageId: string) => Promise<unknown>;
}): Promise<{ user: TUser; bound: boolean }> {
  const user = await create();
  if (!packageId) return { user, bound: false };
  try {
    await bind(user.id, packageId);
    return { user, bound: true };
  } catch (cause) {
    throw new UserCreatedBindFailedError(user, cause);
  }
}
