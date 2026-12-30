import path from "path";
import { v2 as cloudinary } from "cloudinary" ;
import dotenv from "dotenv";
dotenv.config({ path: path.resolve("./config/.env"), quiet: true });

// Configure Cloudinary with the project credentials.
cloudinary.config({
  cloud_name: process.env.CLOUD_NAME,
  api_key: process.env.API_KEY,
  api_secret: process.env.API_SECRET,
});
export default cloudinary;

// Delete an uploaded image by its Cloudinary public ID.
export const deleteCloudImage = async (public_id) => {
  await cloudinary.uploader.destroy(public_id, { timeout: 10000 });
};

export const PROFILE_IMAGE_TRANSFORMATION = [
  { width: 800, height: 800, crop: "limit", quality: "auto:good", fetch_format: "auto" },
];

export const INQUIRY_IMAGE_TRANSFORMATION = [
  { width: 1400, height: 1400, crop: "limit", quality: "auto:good", fetch_format: "auto" },
];

// Upload a profile photo to Cloudinary with automatic resizing and modern format compression.
export const uploadCompressedProfileImage = async (filePath, folder) => {
  const uploadedImage = await cloudinary.uploader.upload(filePath, {
    folder,
    timeout: 30000,
    transformation: PROFILE_IMAGE_TRANSFORMATION,
  });
  return {
    url: optimizeCloudinaryImageUrl(uploadedImage.secure_url),
    publicId: uploadedImage.public_id,
  };
};

// Upload a student/teacher inquiry image with automatic resolution cap and modern format compression.
export const uploadCompressedInquiryImage = async (filePath, folder) => {
  const uploadedImage = await cloudinary.uploader.upload(filePath, {
    folder,
    timeout: 30000,
    transformation: INQUIRY_IMAGE_TRANSFORMATION,
  });
  return {
    url: optimizeCloudinaryImageUrl(uploadedImage.secure_url, 1400),
    publicId: uploadedImage.public_id,
  };
};

// Inject Cloudinary CDN auto-format/auto-quality/width transforms into delivery URLs without breaking existing URLs.
export const optimizeCloudinaryImageUrl = (url, width = 600) => {
  if (typeof url !== "string" || !url.trim()) return null;
  const trimmed = url.trim();
  if (!/^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\//i.test(trimmed)) {
    return trimmed;
  }
  if (/\/image\/upload\/[^/]*(?:f_auto|q_auto)/i.test(trimmed)) {
    return trimmed;
  }
  return trimmed.replace(/\/image\/upload\//i, `/image/upload/f_auto,q_auto:good,w_${width},c_limit/`);
};
