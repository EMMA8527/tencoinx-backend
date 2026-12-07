type UserNameParts = {
  firstName?: string | null;
  otherName?: string | null;
  lastName?: string | null;
};

export function formatUserName(user: UserNameParts): string {
  return [user.firstName, user.otherName, user.lastName]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
    .join(' ');
}
