import { Controller, Get } from "@nestjs/common";
import { PrismaService } from "./prisma/prisma.service";

@Controller('/')
export class AppController {
  constructor(private readonly prisma: PrismaService) { }

  @Get('status-check')
  async appStatusCheck() {

    try {
      await this.prisma.$connect(); // Simple DB check
      // await prisma.$queryRaw`SELECT 1`; for SQL DB
      await this.prisma.adminUser.findFirst({
        where: {},
        select: {
          id: true
        }
      });
      return { status: 'ok' };
    } catch (error) {
      console.log('/v1/status', error)
      return { status: 'error' };
    }
  }

}
