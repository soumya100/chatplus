import { z } from 'zod'

export const addFriendValidator = z.object({
    email: z
        .string()
        .trim()
        .min(1, { message: "Please enter an email or username" })
        .max(100, { message: "Identifier cannot exceed 100 characters" })
})
