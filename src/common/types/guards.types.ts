import { UserSession, User, UserDevice, UserProfile } from "@prisma/client";
import { PlatformStatus } from "src/services/platform-settings/platform-settings.service";

export interface AuthRequest extends Request {
    user: User & { profile?: UserProfile | null };
    session: (UserSession & { device: UserDevice | null })
    sessionId: string;
    platformSettings: PlatformStatus;
}
