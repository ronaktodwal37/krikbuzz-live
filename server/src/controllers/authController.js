import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";
import User from "../models/User.js";
import generateToken from "../utils/generateToken.js";

const BCRYPT_SALT_ROUNDS = 10;
let dummyPasswordHashPromise = null;

const getDummyPasswordHash = () => {
  if (!dummyPasswordHashPromise) {
    dummyPasswordHashPromise = bcrypt
      .hash(crypto.randomBytes(32).toString("hex"), BCRYPT_SALT_ROUNDS)
      .catch((error) => {
        dummyPasswordHashPromise = null;
        throw error;
      });
  }
  return dummyPasswordHashPromise;
};

// Warm up once asynchronously at module load without blocking imports or causing unhandled rejections
void getDummyPasswordHash().catch(() => {});

const signupSchema = z.object({
  name: z
    .string({ error: "Name is required" })
    .trim()
    .min(2, "Name must be at least 2 characters")
    .max(100, "Name must be at most 100 characters"),
  email: z
    .string({ error: "Email is required" })
    .trim()
    .toLowerCase()
    .pipe(z.email("Please provide a valid email address")),
  password: z
    .string({ error: "Password is required" })
    .min(8, "Password must be at least 8 characters")
    .max(72, "Password must be at most 72 characters"),
});

const loginSchema = z.object({
  email: z
    .string({ error: "Email is required" })
    .trim()
    .toLowerCase()
    .pipe(z.email("Please provide a valid email address")),
  password: z
    .string({ error: "Password is required" })
    .min(1, "Password is required"),
});

const formatValidationErrors = (issues) =>
  issues.map((issue) => ({
    field: issue.path.join("."),
    message: issue.message,
  }));

const toPublicUser = (user) => ({
  id: user._id.toString(),
  name: user.name,
  email: user.email,
  role: user.role,
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
});

export const signup = async (req, res, next) => {
  try {
    const parsed = signupSchema.safeParse(req.body ?? {});

    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        errors: formatValidationErrors(parsed.error.issues),
      });
    }

    const { name, email, password } = parsed.data;

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(409).json({
        message: "An account with this email already exists.",
      });
    }

    const salt = await bcrypt.genSalt(BCRYPT_SALT_ROUNDS);
    const hashedPassword = await bcrypt.hash(password, salt);

    // Public signup must always assign role "fan" regardless of request body
    const user = await User.create({
      name,
      email,
      password: hashedPassword,
      role: "fan",
    });

    const token = generateToken(user._id);

    return res.status(201).json({
      token,
      user: toPublicUser(user),
    });
  } catch (error) {
    // Guard against concurrent duplicate email registrations
    if (error?.code === 11000) {
      return res.status(409).json({
        message: "An account with this email already exists.",
      });
    }
    return next(error);
  }
};

export const login = async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body ?? {});

    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        errors: formatValidationErrors(parsed.error.issues),
      });
    }

    const { email, password } = parsed.data;

    const user = await User.findOne({ email }).select("+password");

    if (!user) {
      // Equalize the expensive bcrypt comparison work without claiming constant wall-clock time
      const dummyHash = await getDummyPasswordHash();
      await bcrypt.compare(password, dummyHash);
      return res.status(401).json({
        message: "Invalid email or password.",
      });
    }

    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      return res.status(401).json({
        message: "Invalid email or password.",
      });
    }

    const token = generateToken(user._id);

    return res.status(200).json({
      token,
      user: toPublicUser(user),
    });
  } catch (error) {
    return next(error);
  }
};

export const getMe = (req, res) => {
  return res.status(200).json({
    user: toPublicUser(req.user),
  });
};
