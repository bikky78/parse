import { SESClient, SendTemplatedEmailCommand } from "@aws-sdk/client-ses";
import AWS from "aws-sdk";
import dotenv from "dotenv";

// Load .env variables
dotenv.config();

AWS.config.update({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_KEY,
  region: process.env.REGION,
});

export const s3 = new AWS.S3();

export const uploadToS3 = async (
  buffer,
  key,
  contentType = "application/pdf",
) => {
  const params = {
    Bucket: process.env.S3_BUCKET,
    Key: key,
    Body: buffer,
    ContentType: contentType,
  };
  const { Location } = await s3.upload(params).promise();
  return Location;
};

export const getPresignedURL = async (key, expiresIn = 900) => {
  const params = {
    Bucket: process.env.S3_BUCKET,
    Key: key,
    Expires: expiresIn,
  };
  const url = await s3.getSignedUrlPromise("getObject", params);
  return url;
};

export const downloadFromS3 = async (key) => {
  const params = { Bucket: process.env.S3_BUCKET, Key: key };
  const data = await s3.getObject(params).promise();
  return data.Body; // Buffer
};
