import { Body, Controller, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequestId } from '../../common/decorators/request-id.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ApiErrorResponseDto } from '../../common/filters/api-exception';
import type { AuthenticatedUser } from '../../common/guards/authenticated-user';
import { UuidParamPipe } from '../../common/pipes/uuid-param.pipe';
import { UserStatusChangeDto, UserStatusChangeResponseDto } from './dto/user-status-change.dto';
import { UsersService } from './users.service';

/** Управление пользователями (§23.11): только ADMIN, каждое действие — в admin_audit_log. */
@ApiTags('Admin')
@ApiBearerAuth()
@Controller({ path: 'admin/users', version: '1' })
@Roles('ADMIN')
@ApiUnauthorizedResponse({
  type: ApiErrorResponseDto,
  description: 'Нет или неверный access token',
})
@ApiForbiddenResponse({ type: ApiErrorResponseDto, description: 'Роль не ADMIN' })
export class AdminUsersController {
  constructor(private readonly users: UsersService) {}

  @Post(':id/block')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Заблокировать пользователя',
    description: 'Отзывает все сессии и refresh token families пользователя. Причина обязательна.',
  })
  @ApiOkResponse({ type: UserStatusChangeResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto, description: 'USER_NOT_FOUND' })
  @ApiConflictResponse({ type: ApiErrorResponseDto, description: 'Блокировка самого себя' })
  block(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', UuidParamPipe) id: string,
    @Body() body: UserStatusChangeDto,
    @RequestId() requestId: string | undefined,
  ): Promise<UserStatusChangeResponseDto> {
    return this.users.block({ actorId: actor.id, targetId: id, reason: body.reason, requestId });
  }

  @Post(':id/unblock')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Разблокировать пользователя', description: 'Причина обязательна.' })
  @ApiOkResponse({ type: UserStatusChangeResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto, description: 'USER_NOT_FOUND' })
  unblock(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', UuidParamPipe) id: string,
    @Body() body: UserStatusChangeDto,
    @RequestId() requestId: string | undefined,
  ): Promise<UserStatusChangeResponseDto> {
    return this.users.unblock({ actorId: actor.id, targetId: id, reason: body.reason, requestId });
  }
}
