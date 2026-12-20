import {
    MAX_EMAIL_LENGTH,
    MAX_PROFESSOR_NAME_LENGTH,
    MAX_RATING_LENGTH,
    MAX_REPORT_REASON_LENGTH,
} from "@backend/utils/const";

const formatCount = (count: number) => count.toLocaleString("en-US");

export const formErrors = {
    firstName: "Enter a first name",
    lastName: "Enter a last name",
    nameTooLong: `Use ${MAX_PROFESSOR_NAME_LENGTH} characters or fewer`,
    username: "Enter a username",
    password: "Enter a password",
    department: "Select a department",
    coursePrefix: "Select a course prefix",
    courseNum: "Use a 4-digit course number (1000–5999)",
    course: "Select a course",
    rating: "Select a rating",
    year: "Select a year",
    grade: "Select a grade",
    courseType: "Select a reason for taking this course",
    ratingText: "Write at least 20 characters",
    ratingTextTooLong: `Keep your review to ${formatCount(MAX_RATING_LENGTH)} characters or fewer`,
    email: "Enter a valid email address",
    emailTooLong: `Use an email address of ${MAX_EMAIL_LENGTH} characters or fewer`,
    reportReason: "Explain why this rating should be reviewed",
    reportReasonTooLong: `Keep your reason to ${MAX_REPORT_REASON_LENGTH} characters or fewer`,
    reviewLicense: "Confirm this review is yours and that Polyratings may publish it",
} as const;

export function formError(message: string) {
    return { error: message };
}
