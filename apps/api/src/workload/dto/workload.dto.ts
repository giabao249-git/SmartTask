import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class WorkloadQueryDto {
  @ApiPropertyOptional({
    example: '2026-10-12',
    description: 'Tuần chứa ngày này là tuần đầu; mặc định hôm nay',
  })
  @IsOptional()
  @IsDateString()
  from?: string;
  @ApiPropertyOptional({ default: 4, maximum: 12 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  weeks?: number;
  @ApiPropertyOptional({
    description:
      'Chỉ tính task của dự án này (tải vẫn là của người, xuyên dự án nếu bỏ trống)',
  })
  @IsOptional()
  @IsUUID()
  projectId?: string;
}

export class WorkloadDetailsQueryDto {
  @ApiPropertyOptional({ example: '2026-10-12' })
  @IsOptional()
  @IsDateString()
  week?: string;
  @ApiPropertyOptional({
    description: 'Mặc định: workspace đầu tiên của người đó',
  })
  @IsOptional()
  @IsUUID()
  workspaceId?: string;
}

export class AckAlertDto {
  @ApiPropertyOptional({ example: 'Đã chuyển ST-12 sang Minh' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class CapacityTableQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() sprintId?: string;
  @ApiPropertyOptional({
    type: [String],
    description: 'Chỉ các task này; mặc định = task chưa giao',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('4', { each: true })
  taskIds?: string[];
}

export class RequiredSkillInputDto {
  @IsUUID()
  skillId!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  minLevel?: number;
}

export class CheckAssignmentDto {
  @ApiPropertyOptional({ description: 'Task đã tồn tại (nếu đang sửa người làm)' })
  @IsOptional()
  @IsUUID()
  taskId?: string;

  @ApiPropertyOptional({ type: [String], description: 'Danh sách userId dự kiến giao' })
  @IsArray()
  @ArrayMaxSize(20)
  @IsUUID('4', { each: true })
  assigneeIds!: string[];

  @ApiPropertyOptional({ description: 'Giờ ước lượng (khi tạo task mới hoặc chưa có taskId)' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(400)
  estimateHours?: number;

  @ApiPropertyOptional({ description: 'Độ khó 1–5' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  difficulty?: number;

  @ApiPropertyOptional({ description: 'Ngày bắt đầu YYYY-MM-DD' })
  @IsOptional()
  @IsDateString()
  startDate?: string;

  @ApiPropertyOptional({ description: 'Hạn hoàn thành YYYY-MM-DD' })
  @IsOptional()
  @IsDateString()
  dueDate?: string;

  @ApiPropertyOptional({ description: 'Sprint dự kiến' })
  @IsOptional()
  @IsUUID()
  sprintId?: string;

  @ApiPropertyOptional({ type: [RequiredSkillInputDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RequiredSkillInputDto)
  requiredSkills?: RequiredSkillInputDto[];
}
