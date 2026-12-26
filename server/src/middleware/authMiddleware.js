import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import User from "../models/User.js";

export const protect = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        message: "Authentication required.",
      });
    }

    const token = authHeader.slice(7).trim();

    if (!token) {
      return res.status(401).json({
        message: "Authentication required.",
      });
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return next(new Error("JWT_SECRET is not configured"));
    }

    let decoded;
    try {
      decoded = jwt.verify(token, secret, { algorithms: ["HS256"] });
    } catch (error) {
      if (error.name === "TokenExpiredError") {
        return res.status(401).json({
          message: "Token has expired. Please log in again.",
        });
      }
      return res.status(401).json({
        message: "Invalid authentication token.",
      });
    }

    if (!decoded?.sub || !mongoose.isValidObjectId(decoded.sub)) {
      return res.status(401).json({
        message: "Invalid authentication token.",
      });
    }

    const user = await User.findById(decoded.sub);

    if (!user) {
      return res.status(401).json({
        message: "Invalid authentication token.",
      });
    }

    req.user = user;
    return next();
  } catch (error) {
    return next(error);
  }
};

export const adminOnly = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      message: "Authentication required.",
    });
  }

  if (req.user.role !== "admin") {
    return res.status(403).json({
      message: "Access denied. Admin only.",
    });
  }

  return next();
};

export const adminOrDemoAdmin = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      message: "Authentication required.",
    });
  }

  if (req.user.role !== "admin" && req.user.role !== "demo-admin") {
    return res.status(403).json({
      message: "Access denied. Admin only.",
    });
  }

  return next();
};
