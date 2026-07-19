import {
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { Readable } from 'stream';
import storageConfig from '../config/storage.config';

export interface CompletedUploadPart {
  partNumber: number;
  eTag: string;
}

export interface PresignedGetOptions {
  expiresIn?: number;
  contentDisposition?: string;
}

@Injectable()
export class StorageService implements OnModuleInit {
  constructor(
    private readonly s3Client: S3Client,
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.s3Client.send(
        new HeadBucketCommand({ Bucket: this.config.bucket }),
      );
    } catch {
      await this.s3Client.send(
        new CreateBucketCommand({ Bucket: this.config.bucket }),
      );
    }
  }

  buildVideoKey(channelId: string, videoId: string, extension: string): string {
    return `${channelId}/${videoId}/original.${extension}`;
  }

  buildThumbnailKey(channelId: string, videoId: string): string {
    return `${channelId}/${videoId}/thumbnail.jpg`;
  }

  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<string> {
    const result = await this.s3Client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.config.bucket,
        Key: key,
        ContentType: contentType,
      }),
    );
    return result.UploadId!;
  }

  async getPresignedPartUrl(
    key: string,
    uploadId: string,
    partNumber: number,
  ): Promise<string> {
    return getSignedUrl(
      this.s3Client,
      new UploadPartCommand({
        Bucket: this.config.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
      }),
      { expiresIn: 3600 },
    );
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: CompletedUploadPart[],
  ): Promise<void> {
    await this.s3Client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.config.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: parts.map((part) => ({
            ETag: part.eTag,
            PartNumber: part.partNumber,
          })),
        },
      }),
    );
  }

  async getObjectStream(key: string): Promise<Readable> {
    const result = await this.s3Client.send(
      new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
    );
    return result.Body as Readable;
  }

  async uploadBuffer(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async getPresignedGetUrl(
    key: string,
    opts: PresignedGetOptions = {},
  ): Promise<string> {
    return getSignedUrl(
      this.s3Client,
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        ...(opts.contentDisposition && {
          ResponseContentDisposition: opts.contentDisposition,
        }),
      }),
      { expiresIn: opts.expiresIn ?? 300 },
    );
  }
}
