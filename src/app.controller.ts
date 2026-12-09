import { Controller, Get, Logger } from "@nestjs/common";
import { PrismaService } from "./prisma/prisma.service";
import { redactForLog } from "./utils/text.util";

@Controller('/')
export class AppController {
  private readonly logger = new Logger(AppController.name);

  constructor(private readonly prisma: PrismaService) { }

  @Get('status-check')
  async appStatusCheck() {

    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return { status: 'ok' };
    } catch (error) {
      this.logger.error(`Status check failed: ${redactForLog(error)}`);
      return { status: 'error' };
    }
  }

}
