// app.js
require("dotenv").config();
const https = require("https");
https.globalAgent.maxSockets = 500;
const express = require("express");
const multer = require("multer");
const xlsx = require("xlsx");
const unzipper = require("unzipper");
const {
  sequelize,
  User,
  Employee,
  PFOnboarding,
  PFProfile,
  EmployeeTasksOnboarding,
  EmailLogs,
  LegalEntityMaster,
  TaskEntitiesConfig,
  TaskMasterOnboarding,
  LeaveAccrual,
  EmployeeExitDetails,
  CandidateCustomFormConfig,
  EmployeeOtherDocuments,
  EmployeeOtherDocumentsProfile,
  CandidateDetails,
  AadharMasterProfile,
  PanMasterProfile,
  BankMasterProfile,
  EducationDetailsProfile,
  EmployeeInsuranceDetails,
} = require("./db");
const { sendTemplatedEmail, sendRawEmail } = require("./email.js");
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
//const upload = multer({ dest: "uploads/" });
const upload = multer({ storage: multer.memoryStorage() });
const { Op } = require("sequelize");
const { uploadToS3, getPresignedURL, downloadFromS3 } = require("./util.js");
const JSZip = require("jszip");
const { v4: uuidv4 } = require("uuid");
const fs = require("fs");
const path = require("path");
const mime = require("mime-types");

const {
  AdminConfirmSignUpCommand,
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
  AdminUpdateUserAttributesCommand,
  AuthFlowType,
  CognitoIdentityProviderClient,
  GetUserCommand,
  InitiateAuthCommand,
  MessageActionType,
  RevokeTokenCommand,
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  ListUsersCommand,
} = require("@aws-sdk/client-cognito-identity-provider");

let UserPoolId = process.env.USER_POOL_ID;
let ClientId = process.env.CLIENT_ID;
let region = process.env.REGION;
let providerClient = new CognitoIdentityProviderClient({ region: region });
const EmailTemplate = {
  TASK_ASSIGNED_INVITATION_TO_EMPLOYEE:
    "TaskAssignedInvitationToEmployeeTemplate",
  LOGIN_LINK: "https://hcm.veytan.com/signin-new?",
  ADDRESS_REMINDER: "AddressReminderTemplate",
};

async function checkUserExistsByEmail(email) {
  try {
    const command = new ListUsersCommand({
      UserPoolId: UserPoolId,
      Filter: `email = "${email}"`,
      Limit: 1,
    });

    const response = await providerClient.send(command);

    if (response.Users && response.Users.length > 0) {
      console.log("User found:", response.Users[0].Username);
      return true;
    }

    console.log("User not found");
    return false;
  } catch (error) {
    console.error("Error checking user:", error);
    throw error;
  }
}

app.post("/create_user_excel", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }
    let userData = await User.findAll({});
    const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows = xlsx.utils.sheet_to_json(sheet);

    let bulkCreate = [];
    const skipCognitoEmails = new Set();

    for (const row of rows) {
      let email = row["email"];
      let existsInDB = userData.find(
        (da) => da.email.toLowerCase() === email.toLowerCase(),
      );
      let bulkexists = bulkCreate.find((d) => d.email === email);

      const existsInCognito = await checkUserExistsByEmail(email);
      if (existsInCognito) {
        skipCognitoEmails.add(email.toLowerCase());
      }

      if (existsInDB || bulkexists) {
        console.log(`duplicate email:${email}`);
        continue;
      }

      bulkCreate.push({
        name: row["name"],
        email: row["email"],
        mobile_number: `+91${row["Contact Number"]}`,
        designation: "RM",
        role_id: [],
        corporation_id: 1,
        is_active: true,
        is_first_time_login: true,
        is_external: true,
      });
    }

    await User.bulkCreate(bulkCreate, { ignoreDuplicates: true });

    for (const user of bulkCreate) {
      if (skipCognitoEmails.has(user.email.toLowerCase())) {
        console.log(
          `email already in Cognito, skipping Cognito creation:${user.email}`,
        );
        continue;
      }
      try {
        const createParams = {
          UserPoolId: UserPoolId,
          Username: user.email,
          UserAttributes: [
            { Name: "email", Value: user.email },
            { Name: "phone_number", Value: user.mobile_number },
            { Name: "email_verified", Value: "true" },
            { Name: "phone_number_verified", Value: "true" },
          ],
          MessageAction: MessageActionType.SUPPRESS,
        };
        const createUserCommand = new AdminCreateUserCommand(createParams);
        await providerClient.send(createUserCommand);

        const setPasswordParams = {
          UserPoolId: UserPoolId,
          Username: user.email,
          Password: "Buzzworks@123",
          Permanent: true,
        };
        const setPasswordCommand = new AdminSetUserPasswordCommand(
          setPasswordParams,
        );
        await providerClient.send(setPasswordCommand);
      } catch (cognitoErr) {
        console.error(
          `Failed to create Cognito user for ${user.email}:`,
          cognitoErr,
        );
      }
    }

    res.json({
      message: "Users inserted successfully",
      count: bulkCreate.length,
    });
  } catch (err) {
    console.error("Upload error:", err);
    res.status(500).json({ error: "Something went wrong" });
  }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

app.post("/invite-user", upload.single("file"), async (req, res) => {
  const emailNotSend = [];
  const successEmails = [];
  const skippedEmails = [];

  try {
    // 1. Validate file exists
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({
        error: "No file uploaded",
        message: "Please upload an Excel file",
      });
    }

    // 2. Validate file type (optional but recommended)
    const allowedTypes = [
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.ms-excel",
    ];
    if (!allowedTypes.includes(req.file.mimetype)) {
      return res.status(400).json({
        error: "Invalid file type",
        message: "Please upload a valid Excel file (.xlsx, .xls)",
      });
    }

    // 3. Parse Excel file
    const workbook = xlsx.read(req.file.buffer, { type: "buffer" });

    if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
      return res.status(400).json({
        error: "Invalid Excel file",
        message: "The Excel file does not contain any sheets",
      });
    }

    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows = xlsx.utils.sheet_to_json(sheet);

    // 4. Validate rows and email column
    if (rows.length === 0) {
      return res.status(400).json({
        error: "Empty file",
        message: "The Excel file does not contain any data",
      });
    }

    // Check if Email column exists
    const firstRow = rows[0];
    if (!firstRow.hasOwnProperty("Email")) {
      return res.status(400).json({
        error: "Missing column",
        message: "The Excel file must contain an 'Email' column",
      });
    }

    // 5. Extract and validate emails
    const emailSet = new Set();

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNumber = i + 2; // +2 because Excel is 1-indexed and header is row 1

      // Check if Email field exists and is valid
      if (!row["Email"] || typeof row["Email"] !== "string") {
        emailNotSend.push({
          email: `Row ${rowNumber}: ${row["Email"] || "No email"}`,
          reason: "Invalid or missing email value",
        });
        continue;
      }

      let email = row["Email"].trim();

      // Skip empty emails
      if (!email) {
        emailNotSend.push({
          email: `Row ${rowNumber}: Empty`,
          reason: "Empty email address",
        });
        continue;
      }

      // Basic email validation
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        emailNotSend.push({
          email: `Row ${rowNumber}: ${email}`,
          reason: "Invalid email format",
        });
        continue;
      }

      // Check for duplicates in the file
      if (emailSet.has(email.toLowerCase())) {
        skippedEmails.push({
          email: email,
          reason: "Duplicate email in file",
          row: rowNumber,
        });
        continue;
      }

      emailSet.add(email.toLowerCase());

      // 6. Find user in database
      let userData;
      try {
        userData = await User.findOne({
          where: {
            email: {
              [Op.iLike]: email,
            },
          },
        });
      } catch (dbError) {
        console.error(`Database error for email ${email}:`, dbError);
        emailNotSend.push({
          email: email,
          reason: "Database error",
        });
        continue;
      }

      if (!userData) {
        emailNotSend.push({
          email: email,
          reason: "User not found in database",
        });
        continue;
      }

      // 7. Send invitation email
      try {
        let template = "EmployeeMigrationInvitationTemplate";
        let sendData = {
          candidate_name: userData.name || "User",
          login_link: "https://hcm.veytan.com/signin-new?",
          company_name: "Desiderata",
        };

        // Add timeout for email sending
        await Promise.race([
          sendTemplatedEmail(userData.email, template, sendData, [
            "mansoor.shaik@buzzworks.com",
          ]),
          new Promise(
            (_, reject) =>
              setTimeout(
                () => reject(new Error("Email sending timeout")),
                30000,
              ), // 30-second timeout
          ),
        ]);

        successEmails.push(email);

        // Optional: Rate limiting delay
        if (rows.length > 10) {
          await sleep(50);
        }
      } catch (emailError) {
        console.error(`Failed to send email to ${email}:`, emailError);
        emailNotSend.push({
          email: email,
          reason: `Email sending failed: ${emailError.message}`,
        });
      }
    }

    // 8. Prepare response
    const response = {
      message: "Invitation process completed",
      summary: {
        totalRows: rows.length,
        uniqueEmailsProcessed: emailSet.size,
        invitationsSent: successEmails.length,
        failedToSend: emailNotSend.length,
        skippedDuplicates: skippedEmails.length,
      },
      details: {
        successfulEmails: successEmails,
        failedEmails: emailNotSend,
        skippedEmails: skippedEmails,
      },
    };

    // 9. Log the result (optional)
    console.log(
      `Invitation process completed: ${successEmails.length} sent, ${emailNotSend.length} failed`,
    );

    res.json(response);
  } catch (err) {
    console.error("Upload error:", err);

    // Provide more specific error messages
    let errorMessage = "Something went wrong";
    let statusCode = 500;

    if (err instanceof xlsx.error) {
      errorMessage = "Invalid Excel file format";
      statusCode = 400;
    } else if (err.code === "LIMIT_FILE_SIZE") {
      errorMessage = "File too large. Maximum size is 5MB";
      statusCode = 400;
    }

    res.status(statusCode).json({
      error: errorMessage,
      details: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
});

// app.post("/invite-user", async (req, res) => {
//   let email = "sudharanie@bbspl.in";
//   let userData;
//   try {
//     userData = await User.findOne({
//       where: {
//         email: {
//           [Op.iLike]: email,
//         },
//       },
//     });
//   } catch (dbError) {
//     console.error(`Database error for email ${email}:`, dbError);
//   }

//   // 7. Send invitation email
//   try {
//     let template = "SignUpTemplate";
//     let sendData = {
//       candidate_name: userData.name || "User",
//       login_link: "https://hcm.veytan.com/signin-new?",
//       company_name: "RBL BANK LIMITED",
//     };

//     // Add timeout for email sending
//     await Promise.race([
//       sendTemplatedEmail(
//         userData.email,
//         template,
//         sendData,
//         ["hema@buzzworks.com"],
//         ["hema@buzzworks.com"],
//       ),
//       new Promise((_, reject) =>
//         setTimeout(() => reject(new Error("Email sending timeout")), 30000),
//       ),
//     ]);
//     res.status(200).json({ message: "Invitation Send Successfully" });
//   } catch (emailError) {
//     console.error(`Failed to send email to ${email}:`, emailError);
//   }
// });

app.post("/upload-documents", upload.single("file"), async (req, res) => {
  try {
    // if (!req.file) {
    //   return res.status(400).json({ message: "ZIP file is required" });
    // }
    // const zipPath = req.file.path;
    // const directory = await unzipper.Open.file(zipPath);
    // const limit = pLimit(20);

    // console.log(`Found ${directory.files.length} files in ZIP`);
    let pfData = await PFOnboarding.findAll();
    let uploadedCount = 0;
    let skippedCount = [];
    let failed = [];

    for (const da of pfData) {
      await PFProfile.update(
        { esic_documents: da.esic_documents },
        { where: { candidate_id: da.candidate_id } },
      );
    }
    // await Promise.all(
    //   directory.files.map((entry) =>
    //     limit(async () => {
    //       if (entry.path.endsWith("/")) return;

    //       const fileId = uuidv4();
    //       const filename = path.basename(entry.path);
    //       const ext = path.extname(filename);

    //       const parts = filename.split("-");
    //       const employeeCode = parts[0]?.trim();

    //       if (!employeeCode) {
    //         skippedCount.push({
    //           error: `No employee code found in ${filename}`,
    //         });
    //         console.warn(`No employee code found in ${filename}`);
    //         return;
    //       }

    //       const employee = await Employee.findOne({
    //         where: { employee_code: employeeCode },
    //       });

    //       if (!employee) {
    //         skippedCount.push({
    //           error: `Employee not found for code: ${employeeCode} -> ${filename} `,
    //         });
    //         console.warn(`Employee not found for code: ${employeeCode}`);
    //         return;
    //       }

    //       const buffer = await entry.buffer();
    //       const s3Key = `Employee_Document/Personal_Documents/ESIC_Documents/${fileId}${ext}`;
    //       const mimeType = mime.lookup(entry.path);
    //       const fileSizeBytes = buffer.length;
    //       const fileSizeKB = fileSizeBytes / 1024;
    //       try {
    //         const fileUrl = await uploadToS3(buffer, s3Key);
    //         const presigned_url = await getPresignedURL(s3Key);
    //         const fileDetails = {
    //           file_url: fileUrl,
    //           file_id: fileId,
    //           file_path: s3Key,
    //           file_name: filename,
    //           file_size: fileSizeKB,
    //           file_type: mimeType,
    //           file_size_in_bytes: fileSizeBytes,
    //           presigned_url: presigned_url,
    //         };

    //         let existspf = await PFProfile.findOne({
    //           where: {
    //             candidate_id: employee.candidate_id,
    //           },
    //         });
    //         let existspfOn = await PFOnboarding.findOne({
    //           where: {
    //             candidate_id: employee.candidate_id,
    //           },
    //         });

    //         if (!existspf) {
    //           await PFProfile.create({
    //             candidate_id: employee.candidate_id,
    //             esic_documents: [fileDetails],
    //           });
    //         } else {
    //           let newesic = existspf.esic_documents
    //             ? existspf.esic_documents
    //             : [];
    //           newesic.push(fileDetails);
    //           await PFProfile.update(
    //             {
    //               esic_documents: newesic,
    //             },
    //             {
    //               where: {
    //                 candidate_id: employee.candidate_id,
    //               },
    //             }
    //           );
    //         }

    //         if (!existspfOn) {
    //           await PFOnboarding.create({
    //             candidate_id: employee.candidate_id,
    //             esic_documents: [fileDetails],
    //           });
    //         } else {
    //           let newesic = existspfOn.esic_documents
    //             ? existspfOn.esic_documents
    //             : [];
    //           newesic.push(fileDetails);
    //           await PFOnboarding.update(
    //             {
    //               esic_documents: newesic,
    //             },
    //             {
    //               where: {
    //                 candidate_id: employee.candidate_id,
    //               },
    //             }
    //           );
    //         }

    //         uploadedCount++;
    //         console.log(`Uploaded: ${filename} → ${employeeCode}`);
    //       } catch (err) {
    //         failed.push(filename);
    //         console.error(`Failed: ${filename} -> ${employeeCode}`, err);
    //       }
    //     })
    //   )
    // );

    //fs.unlinkSync(zipPath);
    res.json({
      message: "Documents processed successfully",
      uploadedCount,
      skippedCount,
      failedCount: failed.length,
      failedFiles: failed,
    });
  } catch (error) {
    console.error("Error in upload-documents:", error);
    res
      .status(500)
      .json({ message: "Internal Server Error", error: error.message });
  }
});

app.post("/task_assign", async (req, res) => {
  try {
    const candidateId = [
      476387, 476667, 476757, 451283, 477101, 466711, 473348, 474104, 412453,
      475222, 475764, 475385, 414126, 475870, 475873, 475652, 475763, 475765,
      476022, 476024, 475939, 476050, 476041, 475890, 476026, 476112, 476068,
      476119, 475378, 476114, 476130, 476200, 476196, 476052, 476198, 476165,
      476151, 476266, 476182, 474296, 406778, 476033, 474653, 476243, 476118,
      406199, 476248, 476216, 476354, 405427, 476103, 476063, 409066, 475709,
      475965, 476030, 475762, 475881, 474598, 475725, 475577, 475669, 475591,
      475600, 473424, 465866, 466318, 466156, 473681, 474616, 473959, 475377,
      416954,
    ];
    const employees = await Employee.findAll({
      where: {
        corporation_id: 1,
        client_corp_id: 1460,
        candidate_id: { [Op.in]: candidateId },
        status: { [Op.ne]: "Inactive" },
      },
      attributes: [
        "employee_code",
        "candidate_id",
        "employee_id",
        "first_name",
        "joining_date",
        "legal_entity_id",
        "sub_entity_id",
        "client_le_id",
        "client_sube_id",
        "corporation_id",
        "personal_email",
        "work_email",
      ],
      raw: true,
    });

    const employeeMap = new Map();
    for (const emp of employees) {
      employeeMap.set(emp.candidate_id, emp);
    }

    const foundIds = new Set(employees.map((e) => e.candidate_id));
    const candidateOnlyIds = [...new Set(candidateId)].filter(
      (id) => !foundIds.has(id),
    );
    console.log(
      `[task_assign] array:${candidateId.length} unique:${new Set(candidateId).size} employees_found:${employees.length} candidate_only:${candidateOnlyIds.length}`,
      candidateOnlyIds,
    );

    const candidateIds = employees.map((emp) => emp.candidate_id);
    const employeeTasks = await EmployeeTasksOnboarding.findAll({
      where: { assigned_to: candidateIds },
      attributes: ["assigned_to", "task_id"],
      raw: true,
    });

    const taskMap = new Map();
    for (const task of employeeTasks) {
      if (!taskMap.has(task.assigned_to)) {
        taskMap.set(task.assigned_to, []);
      }
      taskMap.get(task.assigned_to).push(task.task_id);
    }
    const BATCH_SIZE = 500;

    const allOnboardingTasks = await TaskMasterOnboarding.findAll({
      where: {
        group: "onboarding",
        task_for: "Employee",
        corporation_id: 1460,
        is_active: true,
      },
      raw: true,
    });

    const onboardingTaskIds = allOnboardingTasks.map((t) => t.id);

    const allEntitiesConfig = await TaskEntitiesConfig.findAll({
      where: { task_id: onboardingTaskIds },
      attributes: [
        "task_id",
        "legal_entity_id",
        "sub_entity_id",
        "all_entities",
      ],
      raw: true,
    });

    const legalEntities = await LegalEntityMaster.findAll({
      where: {},
      attributes: ["id", "name"],
      raw: true,
    });
    const legalEntityMap = new Map(legalEntities.map((e) => [e.id, e]));
    const today = new Date().toISOString().slice(0, 10);
    const emailLogs = await EmailLogs.findAll({
      where: {
        email_template: EmailTemplate.TASK_ASSIGNED_INVITATION_TO_EMPLOYEE,
        sent_at: today,
      },
      attributes: ["employee_id"],
      raw: true,
    });
    let notprocessed = [];
    for (let i = 0; i < employees.length; i += BATCH_SIZE) {
      const batch = employees.slice(i, i + BATCH_SIZE);

      const promises = batch.map(async (emp) => {
        if (!emp) return;

        const sentEmailSet = new Set(emailLogs.map((e) => e.employee_id));

        const tasksToAssign = allOnboardingTasks.filter((t) => {
          const entityMatch = allEntitiesConfig.find(
            (config) =>
              config.task_id === t.id &&
              (config.all_entities ||
                (config.legal_entity_id === emp.client_le_id &&
                  (!config.sub_entity_id ||
                    config.sub_entity_id === emp.client_sube_id))),
          );
          return entityMatch;
        });

        const alreadyAssignedTasks = new Set(
          taskMap.get(emp.candidate_id) || [],
        );

        let newTasksToAssign = tasksToAssign.filter(
          (t) =>
            [804, 808, 809, 810, 805, 806, 807].includes(t.id) &&
            !alreadyAssignedTasks.has(t.id),
        );

        if (tasksToAssign.length === 0) return;

        const bulkInsertTasks = [];
        const taskTemplate = [];

        for (const task of newTasksToAssign) {
          if (task.due_date.includes("joining")) {
            const [days] = task.due_date.split(" ");
            const joinDate = new Date(emp.joining_date);
            const dueDate = new Date(joinDate);
            dueDate.setDate(joinDate.getDate() + parseInt(days));

            const cutoff = new Date();
            cutoff.setDate(cutoff.getDate() + 14);

            if (dueDate <= cutoff) {
              bulkInsertTasks.push({
                task_id: task.id,
                assigned_to: emp.candidate_id,
                due_date: "2026-09-25",
              });
              taskTemplate.push({
                name: task.name,
                due_date: "2026-09-25",
              });
            }
          }
        }

        if (bulkInsertTasks.length > 0) {
          await EmployeeTasksOnboarding.bulkCreate(bulkInsertTasks);
        }

        // Send email per employee
        if (!sentEmailSet.has(emp.employee_id) && bulkInsertTasks.length > 0) {
          const legalEntityName = legalEntityMap.get(emp.client_le_id)?.name;

          try {
            await sendTemplatedEmail(
              emp.work_email || emp.personal_email,
              EmailTemplate.TASK_ASSIGNED_INVITATION_TO_EMPLOYEE,
              {
                employee_name: emp.first_name,
                company_name: legalEntityName,
                tasks: taskTemplate,
                login_link: `${EmailTemplate.LOGIN_LINK}${Buffer.from(
                  emp.work_email,
                ).toString("base64")}`,
              },
            );

            await EmailLogs.create({
              employee_id: emp.employee_id,
              email_template:
                EmailTemplate.TASK_ASSIGNED_INVITATION_TO_EMPLOYEE,
              sent_at: today,
              status: "sent",
              corporation_id: 1460,
            });
          } catch (err) {
            console.error(`Failed to send email to ${emp.first_name}`, err);
            await EmailLogs.create({
              employee_id: emp.employee_id,
              email_template:
                EmailTemplate.TASK_ASSIGNED_INVITATION_TO_EMPLOYEE,
              sent_at: today,
              status: "failed",
              corporation_id: 1460,
            });
          }
        }
      });

      await Promise.all(promises);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    res.json({
      message: "Data Processed Successfully",
      summary: {
        total_in_array: candidateId.length,
        unique_in_array: new Set(candidateId).size,
        employees_found: employees.length,
        candidate_only_skipped: candidateOnlyIds.length,
      },
      candidate_only_ids: candidateOnlyIds,
      notProcessed: notprocessed,
    });
  } catch (err) {
    console.error("Error while processing task assignments:", err);
    throw new Error(`Failed To Assign Tasks: ${err}`);
  }
});

app.post("/leave_accrual", async (req, res) => {
  try {
    let employeeData = await Employee.findAll({
      where: {
        employee_id: {
          [Op.in]: [
            366685, 366684, 366683, 366682, 366681, 366680, 366679, 366678,
            366677, 366676, 366675, 366674, 366673, 366672, 366671, 366670,
            366669, 366668, 366667, 366666, 366665, 366664, 366663, 366662,
            366653, 366652, 366651, 366650, 366649, 366648, 366647, 366646,
            366645, 366644, 366643, 366642, 366641, 366640, 366639, 366638,
            366637, 366636, 366635, 366634, 366633, 366632, 366631, 366630,
          ],
        },
      },
      attributes: ["employee_id", "corporation_id", "legal_entity_id"],
    });
    await Promise.all(
      employeeData.map(async (da) => {
        let bulk = [
          {
            employee_id: da.employee_id,
            corporation_id: da.corporation_id,
            legal_entity_id: da.legal_entity_id,
            leave_plan_id: 34,
            leave_type_id: 4,
            month: 11,
            year: 2025,
            leave_accrued_count: 15,
            total_accrued_count: 15,
            accrual_type: "yearly",
            limit: 15,
            leave_type_start_from: "2025-11-01 18:30:00.000 +00:00",
            is_active: true,
          },
          {
            employee_id: da.employee_id,
            corporation_id: da.corporation_id,
            legal_entity_id: da.legal_entity_id,
            leave_plan_id: 34,
            leave_type_id: 3,
            month: 11,
            year: 2025,
            leave_accrued_count: 3,
            total_accrued_count: 3,
            accrual_type: "quarterly",
            limit: 15,
            leave_type_start_from: "2025-11-01 18:30:00.000 +00:00",
            is_active: true,
          },
          {
            employee_id: da.employee_id,
            corporation_id: da.corporation_id,
            legal_entity_id: da.legal_entity_id,
            leave_plan_id: 34,
            leave_type_id: 1,
            month: 11,
            year: 2025,
            leave_accrued_count: 1,
            total_accrued_count: 1,
            accrual_type: "monthly",
            limit: 12,
            leave_type_start_from: "2025-11-01 18:30:00.000 +00:00",
            is_active: true,
          },
        ];
        await LeaveAccrual.bulkCreate(bulk);
      }),
    );

    res.json({
      message: "Data Processed Successfully",
    });
  } catch (err) {
    console.error("Error while processing task assignments:", err);
    throw new Error(`Failed To Assign Tasks: ${err}`);
  }
});

app.post("/bulk_exit", upload.single("file"), async (req, res) => {
  try {
    let employeeData = await Employee.findAll({
      where: {
        corporation_id: 36,
      },
      attributes: [
        "employee_id",
        "employee_code",
        "candidate_id",
        "legal_entity_id",
        "corporation_id",
      ],
    });

    const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rowData = xlsx.utils.sheet_to_json(sheet);

    let bulkCreate = [];
    const baseUrl = "https://apis.veytan.com/prod";
    for (let row in rowData) {
      let employee_code = row["employee_code"];
      let exists = employeeData.find(
        (da) => da.employee_code === employee_code.toString().trim(),
      );
      const last_working_date = new Date(row["last_working_day"]);
      const exit_initiated_date = new Date(row["exit_initiated_day"]);
      const formatted = last_working_date.toISOString().split("T")[0];
      if (exists) {
        bulkCreate.push({
          mode_of_exit: "EXIT_RESIGNATION",
          advance_notice_provided: false,
          employee_id: exists.employee_id,
          exit_reason_id: 1,
          last_working_date: last_working_date,
          comment: "exit",
          status: "approved",
          is_approver_changed_last_working_date: true,
          notice_by_policy_last_working_date: last_working_date,
          action_by: 6,
          action_by_type: "user",
          exit_initiated_date: exit_initiated_date,
        });
      }
      (await Employee.update(
        {
          status: "Inactive",
        },
        {
          where: {
            employee_code: employee_code,
          },
        },
      ),
        await User.update(
          {
            is_active: false,
          },
          {
            where: {
              candidate_id: exists.candidate_id,
            },
          },
        ));

      await axios.post(`${baseUrl}/api/payroll/inputs/exits/create`, {
        employees: [
          {
            client_id: 0,
            le_id: exists.legal_entity_id,
            emp_id: exists.employee_id,
            org_id: exists.corporation_id,
            dol: formatted,
          },
        ],
      });
    }
    await EmployeeExitDetails.bulkCreate(bulkCreate);
    res.json({
      message: "Bulk Exit Processed Successfully",
    });
  } catch (err) {
    console.error("Error while processing bulk exit:", err);
    throw new Error(`Error while processing bulk exit: ${err}`);
  }
});

app.post("/send-raw-email", upload.single("file"), async (req, res) => {
  try {
    await sendRawEmail({
      to: ["bikky.kumar@buzzworks.com"],
      cc: ["bikky.kumar@buzzworks.com"],
      replyTo: ["bikky.kumar@buzzworks.com"],
      subject: "Welcome to Veytan",
      htmlBody: `
    <h2>Hello Bikky</h2>
    <p>Your account has been created successfully.</p>
  `,
      attachments: [
        {
          path: "./AboliBallal_CV.pdf",
          mimeType: "application/pdf",
        },
      ],
    });
    res.json({
      message: "Email Sent",
    });
  } catch (err) {
    throw new Error(`Error while Sending Email: ${err}`);
  }
});

app.post("/update-branch-details", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows = xlsx.utils.sheet_to_json(sheet);

    const updated = [];
    const skipped = [];
    const notFound = [];

    for (const row of rows) {
      const candidateId = row["Candidate ID"];
      const branchName = row["Branch Name"];
      const branchAddress = row["Branch Address"];

      if (!candidateId) {
        skipped.push({ row, reason: "Missing Candidate ID" });
        continue;
      }

      const record = await CandidateCustomFormConfig.findOne({
        where: { candidate_id: candidateId, form_id: 199 },
      });

      if (!record) {
        await CandidateCustomFormConfig.create({
          candidate_id: candidateId,
          form_id: 199,
          data: [
            {
              type: "singleSelect",
              label: "Branch Name",
              value: branchName,
              uniqueName: "branch_name",
            },
            {
              type: "dropdown",
              label: "Branch Address",
              value: branchAddress,
              uniqueName: "branch_address",
            },
          ],
        });
        updated.push({ candidateId, action: "created" });
        continue;
      }

      const data = record.data;
      if (!Array.isArray(data)) {
        skipped.push({ candidateId, reason: "data is not an array" });
        continue;
      }

      let changed = false;
      const updatedData = data.map((field) => {
        if (field.uniqueName === "branch_name" && !field.value && branchName) {
          changed = true;
          return { ...field, value: branchName };
        }
        if (
          field.uniqueName === "branch_address" &&
          !field.value &&
          branchAddress
        ) {
          changed = true;
          return { ...field, value: branchAddress };
        }
        return field;
      });

      if (changed) {
        await CandidateCustomFormConfig.update(
          { data: updatedData },
          { where: { id: record.id } },
        );
        updated.push({ candidateId, recordId: record.id });
      } else {
        skipped.push({
          candidateId,
          recordId: record.id,
          reason: "values already set or fields not found",
        });
      }
    }

    res.json({
      message: "Branch details update completed",
      summary: {
        totalRows: rows.length,
        updated: updated.length,
        skipped: skipped.length,
        notFound: notFound.length,
      },
      details: { updated, skipped, notFound },
    });
  } catch (err) {
    console.error("Error updating branch details:", err);
    res
      .status(500)
      .json({ error: "Something went wrong", details: err.message });
  }
});

//bulk department and designation update

app.post(
  "/update-employee-dept-desig",
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];
      const rows = xlsx.utils.sheet_to_json(sheet);

      const updatePayload = [];
      const skipped = [];

      for (const row of rows) {
        const employeeCode = row["employee_code"]?.toString().trim();
        const corporationId = parseInt(row["corporation_id"]);
        const legalEntityId = parseInt(row["legal_entity_id"]);
        const designationId = parseInt(row["designation_id"]);
        const departmentId = parseInt(row["department_id"]);

        if (!employeeCode || isNaN(corporationId) || isNaN(legalEntityId)) {
          skipped.push({
            employeeCode,
            reason: "Missing employee_code / corporation_id / legal_entity_id",
          });
          continue;
        }

        if (isNaN(designationId) && isNaN(departmentId)) {
          skipped.push({
            employeeCode,
            reason: "Neither designation_id nor department_id provided",
          });
          continue;
        }

        updatePayload.push({
          employeeCode,
          designationId: isNaN(designationId) ? null : designationId,
          departmentId: isNaN(departmentId) ? null : departmentId,
          corporationId,
          legalEntityId,
        });
      }

      // Bulk update using VALUES list — one query per chunk of 1000 rows
      const CHUNK_SIZE = 1000;
      let totalUpdated = 0;

      for (let i = 0; i < updatePayload.length; i += CHUNK_SIZE) {
        const chunk = updatePayload.slice(i, i + CHUNK_SIZE);

        const values = chunk
          .map(
            (_, idx) =>
              `($${idx * 5 + 1}, $${idx * 5 + 2}::int, $${idx * 5 + 3}::int, $${idx * 5 + 4}::int, $${idx * 5 + 5}::int)`,
          )
          .join(", ");

        const params = chunk.flatMap((r) => [
          r.employeeCode,
          r.designationId,
          r.departmentId,
          r.corporationId,
          r.legalEntityId,
        ]);

        const sql = `
        UPDATE employee.employee AS e
        SET designation_id = COALESCE(v.designation_id, e.designation_id),
            department_id  = COALESCE(v.department_id, e.department_id)
        FROM (VALUES ${values}) AS v(employee_code, designation_id, department_id, corporation_id, legal_entity_id)
        WHERE e.employee_code   = v.employee_code
          AND e.corporation_id  = v.corporation_id
          AND e.legal_entity_id = v.legal_entity_id
      `;

        const [, meta] = await sequelize.query(sql, { bind: params });
        totalUpdated += meta?.rowCount ?? 0;
      }

      // Find unmatched rows — check each condition separately to surface the reason
      const notUpdated = [];
      if (totalUpdated < updatePayload.length) {
        const allCodes = updatePayload.map((r) => r.employeeCode);
        const found = await Employee.findAll({
          where: { employee_code: { [Op.in]: allCodes } },
          attributes: [
            "employee_code",
            "corporation_id",
            "legal_entity_id",
            "status",
          ],
          raw: true,
        });

        const foundMap = new Map();
        for (const e of found) {
          const key = `${e.employee_code}_${e.corporation_id}_${e.legal_entity_id}`;
          foundMap.set(key, e);
        }

        for (const r of updatePayload) {
          const key = `${r.employeeCode}_${r.corporationId}_${r.legalEntityId}`;
          const emp = foundMap.get(key);
          if (!emp) {
            const codeExists = found.find(
              (e) => e.employee_code === r.employeeCode,
            );
            notUpdated.push({
              employeeCode: r.employeeCode,
              reason: codeExists
                ? `corp/legal mismatch — DB has corporation_id:${codeExists.corporation_id} legal_entity_id:${codeExists.legal_entity_id}`
                : "employee_code not found in DB",
            });
          }
        }
      }

      res.json({
        message: "Employee designation update completed",
        summary: {
          totalRows: rows.length,
          totalUpdated,
          notUpdated: notUpdated.length,
          skipped: skipped.length,
        },
        notUpdatedDetails: notUpdated,
        skippedDetails: skipped,
      });
    } catch (err) {
      console.error("Error updating employee dept/desig:", err);
      res
        .status(500)
        .json({ error: "Something went wrong", details: err.message });
    }
  },
);

// ---------------------------------------------------------------------------
// POST /update-employee-dept-desig-v2
// Excel columns: employee_id, department_id
app.post(
  "/update-employee-dept-desig-v2",
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });

      const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
      const rows = xlsx.utils.sheet_to_json(
        workbook.Sheets[workbook.SheetNames[0]],
      );

      const updatePayload = [];
      const skipped = [];

      for (const row of rows) {
        const employeeId = parseInt(row["employee_id"]);
        const departmentId = parseInt(row["department_id"]);

        if (isNaN(employeeId) || isNaN(departmentId)) {
          skipped.push({
            employeeId,
            reason: isNaN(employeeId)
              ? "Missing or invalid employee_id"
              : "Missing or invalid department_id",
          });
          continue;
        }

        updatePayload.push({ employeeId, departmentId });
      }

      if (updatePayload.length === 0)
        return res.json({
          message: "No valid rows to process",
          summary: { totalRows: rows.length, skipped: skipped.length },
          skippedDetails: skipped,
        });

      const CHUNK_SIZE = 1000;
      let totalUpdated = 0;

      for (let i = 0; i < updatePayload.length; i += CHUNK_SIZE) {
        const chunk = updatePayload.slice(i, i + CHUNK_SIZE);

        const values = chunk
          .map((_, idx) => `($${idx * 2 + 1}::int, $${idx * 2 + 2}::int)`)
          .join(", ");

        const params = chunk.flatMap((r) => [r.employeeId, r.departmentId]);

        const sql = `
          UPDATE employee.employee AS e
          SET department_id = v.department_id
          FROM (VALUES ${values}) AS v(employee_id, department_id)
          WHERE e.employee_id = v.employee_id
        `;

        const [, meta] = await sequelize.query(sql, { bind: params });
        totalUpdated += meta?.rowCount ?? 0;
      }

      const notFound = [];
      if (totalUpdated < updatePayload.length) {
        const allIds = updatePayload.map((r) => r.employeeId);
        const found = await Employee.findAll({
          where: { employee_id: { [Op.in]: allIds } },
          attributes: ["employee_id"],
          raw: true,
        });
        const foundSet = new Set(found.map((e) => e.employee_id));
        for (const r of updatePayload) {
          if (!foundSet.has(r.employeeId))
            notFound.push({
              employeeId: r.employeeId,
              reason: "employee_id not found in DB",
            });
        }
      }

      res.json({
        message: "Employee department update completed",
        summary: {
          totalRows: rows.length,
          totalUpdated,
          notFound: notFound.length,
          skipped: skipped.length,
        },
        notFoundDetails: notFound,
        skippedDetails: skipped,
      });
    } catch (err) {
      console.error("Error updating employee department v2:", err);
      res
        .status(500)
        .json({ error: "Something went wrong", details: err.message });
    }
  },
);

// ---------------------------------------------------------------------------
// POST /update-employee-pf-uan
// Excel columns: email, corporation_id, pf_id, uan
// Resolves candidate_id from employee.employee using personal_email + corporation_id,
// then bulk-updates both:
//   cs_in.pf_master_onboarding  (pf_id, uan)
//   cs_in.pf_master_profile     (pf_id, uan, corporation_id, personal_email)
// ---------------------------------------------------------------------------
app.post("/update-employee-pf-uan", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows = xlsx.utils.sheet_to_json(sheet);

    const inputPayload = [];
    const skipped = [];

    for (const row of rows) {
      const email = row["email"]?.toString().trim().toLowerCase();
      const corporationId = parseInt(row["corporation_id"]);
      const pfId = row["pf_id"]?.toString().trim() || null;
      const uan = row["uan"]?.toString().trim() || null;

      if (!email || isNaN(corporationId) || (!pfId && !uan)) {
        skipped.push({
          email,
          reason:
            !email || isNaN(corporationId)
              ? "Missing or invalid email / corporation_id"
              : "Both pf_id and uan are empty — nothing to update",
        });
        continue;
      }

      inputPayload.push({ email, corporationId, pfId, uan });
    }

    if (inputPayload.length === 0) {
      return res.json({
        message: "No valid rows to process",
        summary: {
          totalRows: rows.length,
          totalUpdated: 0,
          notUpdated: 0,
          skipped: skipped.length,
        },
        skippedDetails: skipped,
      });
    }

    // ── Step 1: resolve candidate_id via personal_email + corporation_id ──
    const allEmails = inputPayload.map((r) => r.email); // already trimmed + lowercased

    const employees = await Employee.findAll({
      where: {
        [Op.and]: [
          // TRIM + LOWER on DB side handles trailing spaces & mixed case in DB
          sequelize.where(
            sequelize.fn(
              "LOWER",
              sequelize.fn("TRIM", sequelize.col("personal_email")),
            ),
            { [Op.in]: allEmails },
          ),
          { status: "Active" },
        ],
      },
      attributes: [
        "personal_email",
        "corporation_id",
        "candidate_id",
        "status",
      ],
      raw: true,
    });

    // Normalise DB emails (trim + lowercase) for consistent keying
    const empMap = new Map();
    const foundEmailSet = new Set();
    for (const e of employees) {
      const normEmail = e.personal_email?.trim().toLowerCase();
      foundEmailSet.add(normEmail);
      const key = `${normEmail}_${e.corporation_id}`;
      empMap.set(key, { ...e, personal_email: normEmail });
    }

    const updatePayload = []; // rows with resolved candidate_id
    const notResolved = []; // all failure reasons collected here

    // 1. Flag every input email that had zero DB match upfront
    for (const r of inputPayload) {
      if (!foundEmailSet.has(r.email)) {
        notResolved.push({
          email: r.email,
          reason: "email not found in DB (or employee not Active)",
        });
      }
    }

    // 2. For emails that were found, check corp match & candidate_id
    for (const r of inputPayload) {
      if (!foundEmailSet.has(r.email)) continue; // already captured above

      const key = `${r.email}_${r.corporationId}`;
      const emp = empMap.get(key);

      if (!emp) {
        // Email exists in DB but corporation_id doesn't match
        const anyMatch = employees.find(
          (e) => e.personal_email?.trim().toLowerCase() === r.email,
        );
        notResolved.push({
          email: r.email,
          reason: `corporation mismatch — DB has corporation_id:${anyMatch?.corporation_id}`,
        });
        continue;
      }

      if (!emp.candidate_id) {
        notResolved.push({
          email: r.email,
          reason: "employee has no candidate_id",
        });
        continue;
      }

      updatePayload.push({
        ...r,
        candidateId: emp.candidate_id,
        personalEmail: emp.personal_email,
      });
    }

    // ── Step 2: bulk-update both PF tables in chunks of 1000 ─────────────
    const CHUNK_SIZE = 1000;
    let totalUpdatedOnboarding = 0;
    let totalUpdatedProfile = 0;

    for (let i = 0; i < updatePayload.length; i += CHUNK_SIZE) {
      const chunk = updatePayload.slice(i, i + CHUNK_SIZE);

      // pf_master_onboarding — updates pf_id & uan (3 cols)
      const valuesOn = chunk
        .map(
          (_, idx) =>
            `($${idx * 3 + 1}::int, $${idx * 3 + 2}, $${idx * 3 + 3})`,
        )
        .join(", ");

      const paramsOn = chunk.flatMap((r) => [r.candidateId, r.pfId, r.uan]);

      const sqlOnboarding = `
          UPDATE cs_in.pf_master_onboarding AS t
          SET pf_id  = v.pf_id,
              uan = v.uan
          FROM (VALUES ${valuesOn}) AS v(candidate_id, pf_id, uan)
          WHERE t.candidate_id = v.candidate_id
        `;
      const [, metaOn] = await sequelize.query(sqlOnboarding, {
        bind: paramsOn,
      });
      totalUpdatedOnboarding += metaOn?.rowCount ?? 0;

      // pf_master_profile — updates pf_id, uan only (3 cols)
      const valuesPr = chunk
        .map(
          (_, idx) =>
            `($${idx * 3 + 1}::int, $${idx * 3 + 2}, $${idx * 3 + 3})`,
        )
        .join(", ");

      const paramsPr = chunk.flatMap((r) => [r.candidateId, r.pfId, r.uan]);

      const sqlProfile = `
          UPDATE cs_in.pf_master_profile AS t
          SET pf_id      = v.pf_id,
              uan = v.uan
          FROM (VALUES ${valuesPr}) AS v(candidate_id, pf_id, uan)
          WHERE t.candidate_id = v.candidate_id
        `;
      const [, metaPr] = await sequelize.query(sqlProfile, {
        bind: paramsPr,
      });
      totalUpdatedProfile += metaPr?.rowCount ?? 0;
    }

    const notFoundInDB = notResolved.filter((r) =>
      r.reason.startsWith("email not found"),
    );
    const corpMismatch = notResolved.filter((r) =>
      r.reason.startsWith("corporation mismatch"),
    );
    const noCandidate = notResolved.filter((r) =>
      r.reason.startsWith("employee has no candidate_id"),
    );

    res.json({
      message: "Employee PF / UAN update completed",
      summary: {
        totalRows: rows.length,
        validRows: updatePayload.length,
        updatedInOnboarding: totalUpdatedOnboarding,
        updatedInProfile: totalUpdatedProfile,
        notFoundInDB: notFoundInDB.length,
        corporationMismatch: corpMismatch.length,
        noCandidate: noCandidate.length,
        skipped: skipped.length,
      },
      notFoundInDB,
      corporationMismatchDetails: corpMismatch,
      noCandidateDetails: noCandidate,
      skippedDetails: skipped,
    });
  } catch (err) {
    console.error("Error updating employee PF/UAN:", err);
    res
      .status(500)
      .json({ error: "Something went wrong", details: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /update-employee-bank-details
// Excel columns: email, corporation_id, account_number, ifsc_code, bank_name, account_type
// Resolves candidate_id from employee.employee using personal_email + corporation_id,
// then bulk-updates both:
//   cs_in.bank_master_onboarding  (account_number, ifsc_code, bank_name, account_type)
//   cs_in.bank_master_profile     (account_number, ifsc_code, bank_name, account_type)
// ---------------------------------------------------------------------------
app.post(
  "/update-employee-bank-details",
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];
      const rows = xlsx.utils.sheet_to_json(sheet);

      const inputPayload = [];
      const skipped = [];

      for (const row of rows) {
        const email = row["email"]?.toString().trim().toLowerCase();
        const corporationId = 714; //parseInt(row["corporation_id"]);
        const bankAccountNumber =
          row["bank_account_number"]?.toString().trim() || null;
        const ifscCode = row["ifsc_code"]?.toString().trim() || null;
        const bankName = row["bank_name"]?.toString().trim() || null;

        if (
          !email ||
          isNaN(corporationId) ||
          (!bankAccountNumber && !ifscCode && !bankName)
        ) {
          skipped.push({
            email,
            reason:
              !email || isNaN(corporationId)
                ? "Missing or invalid email / corporation_id"
                : "All bank fields are empty — nothing to update",
          });
          continue;
        }

        inputPayload.push({
          email,
          corporationId,
          bankAccountNumber,
          ifscCode,
          bankName,
        });
      }

      if (inputPayload.length === 0) {
        return res.json({
          message: "No valid rows to process",
          summary: {
            totalRows: rows.length,
            totalUpdated: 0,
            skipped: skipped.length,
          },
          skippedDetails: skipped,
        });
      }

      // ── Step 1: resolve candidate_id via personal_email + corporation_id ──
      const allEmails = inputPayload.map((r) => r.email);

      const employees = await Employee.findAll({
        where: {
          [Op.and]: [
            sequelize.where(
              sequelize.fn(
                "LOWER",
                sequelize.fn("TRIM", sequelize.col("personal_email")),
              ),
              { [Op.in]: allEmails },
            ),
            { status: "Active" },
          ],
        },
        attributes: [
          "personal_email",
          "corporation_id",
          "candidate_id",
          "status",
        ],
        raw: true,
      });

      const empMap = new Map();
      const foundEmailSet = new Set();
      for (const e of employees) {
        const normEmail = e.personal_email?.trim().toLowerCase();
        foundEmailSet.add(normEmail);
        const key = `${normEmail}_${e.corporation_id}`;
        empMap.set(key, { ...e, personal_email: normEmail });
      }

      const updatePayload = [];
      const notResolved = [];

      for (const r of inputPayload) {
        if (!foundEmailSet.has(r.email)) {
          notResolved.push({
            email: r.email,
            reason: "email not found in DB (or employee not Active)",
          });
        }
      }

      for (const r of inputPayload) {
        if (!foundEmailSet.has(r.email)) continue;

        const key = `${r.email}_${r.corporationId}`;
        const emp = empMap.get(key);

        if (!emp) {
          const anyMatch = employees.find(
            (e) => e.personal_email?.trim().toLowerCase() === r.email,
          );
          notResolved.push({
            email: r.email,
            reason: `corporation mismatch — DB has corporation_id:${anyMatch?.corporation_id}`,
          });
          continue;
        }

        if (!emp.candidate_id) {
          notResolved.push({
            email: r.email,
            reason: "employee has no candidate_id",
          });
          continue;
        }

        updatePayload.push({ ...r, candidateId: emp.candidate_id });
      }

      // ── Step 2: bulk-update both bank tables via unnest (one query each) ───
      let totalUpdatedOnboarding = 0;
      let totalUpdatedProfile = 0;

      if (updatePayload.length > 0) {
        const bindParams = [
          updatePayload.map((r) => r.candidateId), // $1 int[]
          updatePayload.map((r) => r.bankAccountNumber), // $2 text[]
          updatePayload.map((r) => r.ifscCode), // $3 text[]
          updatePayload.map((r) => r.bankName), // $4 text[]
        ];

        const sqlOnboarding = `
          UPDATE cs_in.bank_master_onboarding AS t
          SET bank_account_number = v.bank_account_number,
              bank_ifsc_code      = v.bank_ifsc_code,
              bank_name           = v.bank_name
          FROM unnest($1::int[], $2::text[], $3::text[], $4::text[])
            AS v(candidate_id, bank_account_number, bank_ifsc_code, bank_name)
          WHERE t.candidate_id = v.candidate_id
        `;
        const [, metaOn] = await sequelize.query(sqlOnboarding, {
          bind: bindParams,
        });
        totalUpdatedOnboarding = metaOn?.rowCount ?? 0;

        const sqlProfile = `
          UPDATE cs_in.bank_master_profile AS t
          SET bank_account_number = v.bank_account_number,
              bank_ifsc_code      = v.bank_ifsc_code,
              bank_name           = v.bank_name
          FROM unnest($1::int[], $2::text[], $3::text[], $4::text[])
            AS v(candidate_id, bank_account_number, bank_ifsc_code, bank_name)
          WHERE t.candidate_id = v.candidate_id
        `;
        const [, metaPr] = await sequelize.query(sqlProfile, {
          bind: bindParams,
        });
        totalUpdatedProfile = metaPr?.rowCount ?? 0;
      }

      const notFoundInDB = notResolved.filter((r) =>
        r.reason.startsWith("email not found"),
      );
      const corpMismatch = notResolved.filter((r) =>
        r.reason.startsWith("corporation mismatch"),
      );
      const noCandidate = notResolved.filter((r) =>
        r.reason.startsWith("employee has no candidate_id"),
      );

      res.json({
        message: "Employee bank details update completed",
        summary: {
          totalRows: rows.length,
          validRows: updatePayload.length,
          updatedInOnboarding: totalUpdatedOnboarding,
          updatedInProfile: totalUpdatedProfile,
          notFoundInDB: notFoundInDB.length,
          corporationMismatch: corpMismatch.length,
          noCandidate: noCandidate.length,
          skipped: skipped.length,
        },
        notFoundInDB,
        corporationMismatchDetails: corpMismatch,
        noCandidateDetails: noCandidate,
        skippedDetails: skipped,
      });
    } catch (err) {
      console.error("Error updating employee bank details:", err);
      res
        .status(500)
        .json({ error: "Something went wrong", details: err.message });
    }
  },
);

app.post(
  "/update-employee-pan-details",
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];
      const rows = xlsx.utils.sheet_to_json(sheet);

      const inputPayload = [];
      const skipped = [];

      for (const row of rows) {
        const email = row["email"]?.toString().trim().toLowerCase();
        const corporationId = 714;
        const panNumber = row["pan_number"]?.toString().trim() || null;

        if (!email || isNaN(corporationId) || !panNumber) {
          skipped.push({
            email,
            reason:
              !email || isNaN(corporationId)
                ? "Missing or invalid email / corporation_id"
                : "pan_number is empty — nothing to update",
          });
          continue;
        }

        inputPayload.push({ email, corporationId, panNumber });
      }

      if (inputPayload.length === 0) {
        return res.json({
          message: "No valid rows to process",
          summary: {
            totalRows: rows.length,
            totalUpdated: 0,
            skipped: skipped.length,
          },
          skippedDetails: skipped,
        });
      }

      // Step 1: resolve candidate_id via personal_email + corporation_id
      const allEmails = inputPayload.map((r) => r.email);

      const employees = await Employee.findAll({
        where: {
          [Op.and]: [
            sequelize.where(
              sequelize.fn(
                "LOWER",
                sequelize.fn("TRIM", sequelize.col("personal_email")),
              ),
              { [Op.in]: allEmails },
            ),
          ],
        },
        attributes: ["personal_email", "corporation_id", "candidate_id"],
        raw: true,
      });

      const empMap = new Map();
      const foundEmailSet = new Set();
      for (const e of employees) {
        const normEmail = e.personal_email?.trim().toLowerCase();
        foundEmailSet.add(normEmail);
        empMap.set(`${normEmail}_${e.corporation_id}`, {
          ...e,
          personal_email: normEmail,
        });
      }

      const updatePayload = [];
      const notResolved = [];

      for (const r of inputPayload) {
        if (!foundEmailSet.has(r.email)) {
          notResolved.push({ email: r.email, reason: "email not found in DB" });
          continue;
        }

        const emp = empMap.get(`${r.email}_${r.corporationId}`);
        if (!emp) {
          const anyMatch = employees.find(
            (e) => e.personal_email?.trim().toLowerCase() === r.email,
          );
          notResolved.push({
            email: r.email,
            reason: `corporation mismatch — DB has corporation_id:${anyMatch?.corporation_id}`,
          });
          continue;
        }

        if (!emp.candidate_id) {
          notResolved.push({
            email: r.email,
            reason: "employee has no candidate_id",
          });
          continue;
        }

        updatePayload.push({ ...r, candidateId: emp.candidate_id });
      }

      // Step 2: bulk-update both PAN tables via unnest
      let totalUpdatedOnboarding = 0;
      let totalUpdatedProfile = 0;

      if (updatePayload.length > 0) {
        const bindParams = [
          updatePayload.map((r) => r.candidateId), // $1 int[]
          updatePayload.map((r) => r.panNumber), // $2 text[]
        ];

        const sqlOnboarding = `
          UPDATE cs_in.pan_master_onboarding AS t
          SET pan_number = v.pan_number
          FROM unnest($1::int[], $2::text[])
            AS v(candidate_id, pan_number)
          WHERE t.candidate_id = v.candidate_id
        `;
        const [, metaOn] = await sequelize.query(sqlOnboarding, {
          bind: bindParams,
        });
        totalUpdatedOnboarding = metaOn?.rowCount ?? 0;

        const sqlProfile = `
          UPDATE cs_in.pan_master_profile AS t
          SET pan_number = v.pan_number
          FROM unnest($1::int[], $2::text[])
            AS v(candidate_id, pan_number)
          WHERE t.candidate_id = v.candidate_id
        `;
        const [, metaPr] = await sequelize.query(sqlProfile, {
          bind: bindParams,
        });
        totalUpdatedProfile = metaPr?.rowCount ?? 0;
      }

      const notFoundInDB = notResolved.filter((r) =>
        r.reason.startsWith("email not found"),
      );
      const corpMismatch = notResolved.filter((r) =>
        r.reason.startsWith("corporation mismatch"),
      );
      const noCandidate = notResolved.filter((r) =>
        r.reason.startsWith("employee has no candidate_id"),
      );

      res.json({
        message: "Employee PAN details update completed",
        summary: {
          totalRows: rows.length,
          validRows: updatePayload.length,
          updatedInOnboarding: totalUpdatedOnboarding,
          updatedInProfile: totalUpdatedProfile,
          notFoundInDB: notFoundInDB.length,
          corporationMismatch: corpMismatch.length,
          noCandidate: noCandidate.length,
          skipped: skipped.length,
        },
        notFoundInDB,
        corporationMismatchDetails: corpMismatch,
        noCandidateDetails: noCandidate,
        skippedDetails: skipped,
      });
    } catch (err) {
      console.error("Error updating employee PAN details:", err);
      res
        .status(500)
        .json({ error: "Something went wrong", details: err.message });
    }
  },
);

// POST /update-pf-uan-by-empid
app.post(
  "/update-employee-pf-uan-v2",
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });

      const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
      const rows = xlsx.utils.sheet_to_json(
        workbook.Sheets[workbook.SheetNames[0]],
      );

      const inputPayload = [];
      const skipped = [];

      for (const row of rows) {
        const empId = parseInt(row["emp_id"]);
        const pfId = row["pf_id"]?.toString().trim() || null;
        const uan = row["uan"]?.toString().trim() || null;
        const esicNumber = row["esic_number"]?.toString().trim() || null;

        if (isNaN(empId) || (!pfId && !uan && !esicNumber)) {
          skipped.push({
            empId,
            reason: isNaN(empId)
              ? "Missing or invalid emp_id"
              : "All fields (pf_id, uan, esic_number) are empty",
          });
          continue;
        }
        inputPayload.push({ empId, pfId, uan, esicNumber });
      }

      if (inputPayload.length === 0)
        return res.json({
          message: "No valid rows to process",
          summary: { totalRows: rows.length, skipped: skipped.length },
          skippedDetails: skipped,
        });

      const allEmpIds = inputPayload.map((r) => r.empId);
      const employees = await Employee.findAll({
        where: { employee_id: { [Op.in]: allEmpIds } },
        attributes: ["employee_id", "candidate_id"],
        raw: true,
      });

      const empMap = new Map(
        employees.map((e) => [e.employee_id, e.candidate_id]),
      );

      const updatePayload = [];
      const notFound = [];
      for (const r of inputPayload) {
        const candidateId = empMap.get(r.empId);
        if (!candidateId) {
          notFound.push({ empId: r.empId, reason: "emp_id not found in DB" });
          continue;
        }
        updatePayload.push({ ...r, candidateId });
      }

      const CHUNK_SIZE = 1000;
      let totalUpdatedOnboarding = 0,
        totalUpdatedProfile = 0;

      for (let i = 0; i < updatePayload.length; i += CHUNK_SIZE) {
        const chunk = updatePayload.slice(i, i + CHUNK_SIZE);
        const values = chunk
          .map(
            (_, idx) =>
              `($${idx * 4 + 1}::int, $${idx * 4 + 2}, $${idx * 4 + 3}, $${idx * 4 + 4})`,
          )
          .join(", ");
        const params = chunk.flatMap((r) => [
          r.candidateId,
          r.pfId,
          r.uan,
          r.esicNumber,
        ]);

        const [, metaOn] = await sequelize.query(
          `UPDATE cs_in.pf_master_onboarding AS t
           SET pf_id = COALESCE(v.pf_id, t.pf_id),
               uan = COALESCE(v.uan, t.uan),
               esic_number = COALESCE(v.esic_number, t.esic_number)
           FROM (VALUES ${values}) AS v(candidate_id, pf_id, uan, esic_number)
           WHERE t.candidate_id = v.candidate_id`,
          { bind: params },
        );
        totalUpdatedOnboarding += metaOn?.rowCount ?? 0;

        const [, metaPr] = await sequelize.query(
          `UPDATE cs_in.pf_master_profile AS t
           SET pf_id = COALESCE(v.pf_id, t.pf_id),
               uan = COALESCE(v.uan, t.uan),
               esic_number = COALESCE(v.esic_number, t.esic_number)
           FROM (VALUES ${values}) AS v(candidate_id, pf_id, uan, esic_number)
           WHERE t.candidate_id = v.candidate_id`,
          { bind: params },
        );
        totalUpdatedProfile += metaPr?.rowCount ?? 0;
      }

      // INSERT for candidates with no existing record in each table
      const allCandidateIds = updatePayload.map((r) => r.candidateId);
      let totalInsertedOnboarding = 0,
        totalInsertedProfile = 0;

      for (const [tableName, setInserted] of [
        [
          "pf_master_onboarding",
          (n) => {
            totalInsertedOnboarding = n;
          },
        ],
        [
          "pf_master_profile",
          (n) => {
            totalInsertedProfile = n;
          },
        ],
      ]) {
        const [existingRows] = await sequelize.query(
          `SELECT candidate_id FROM cs_in.${tableName} WHERE candidate_id = ANY($1::int[])`,
          { bind: [allCandidateIds] },
        );
        const existingSet = new Set(existingRows.map((r) => r.candidate_id));
        // deduplicate by candidateId to prevent duplicate rows from same Excel
        const seenIds = new Set();
        const toInsert = updatePayload.filter((r) => {
          if (existingSet.has(r.candidateId) || seenIds.has(r.candidateId))
            return false;
          seenIds.add(r.candidateId);
          return true;
        });

        let inserted = 0;
        for (let i = 0; i < toInsert.length; i += CHUNK_SIZE) {
          const chunk = toInsert.slice(i, i + CHUNK_SIZE);
          const values = chunk
            .map(
              (_, idx) =>
                `($${idx * 4 + 1}::int, $${idx * 4 + 2}, $${idx * 4 + 3}, $${idx * 4 + 4}, NOW(), NOW())`,
            )
            .join(", ");
          const params = chunk.flatMap((r) => [
            r.candidateId,
            r.pfId,
            r.uan,
            r.esicNumber,
          ]);
          const [, meta] = await sequelize.query(
            `INSERT INTO cs_in.${tableName} (candidate_id, pf_id, uan, esic_number, "createdAt", "updatedAt") VALUES ${values}`,
            { bind: params },
          );
          inserted += meta?.rowCount ?? 0;
        }
        setInserted(inserted);
      }

      res.json({
        message: "PF/UAN/ESIC update completed",
        summary: {
          totalRows: rows.length,
          validRows: updatePayload.length,
          updatedInOnboarding: totalUpdatedOnboarding,
          insertedInOnboarding: totalInsertedOnboarding,
          updatedInProfile: totalUpdatedProfile,
          insertedInProfile: totalInsertedProfile,
          notFound: notFound.length,
          skipped: skipped.length,
        },
        notFoundDetails: notFound,
        skippedDetails: skipped,
      });
    } catch (err) {
      console.error("Error updating PF/UAN:", err);
      res
        .status(500)
        .json({ error: "Something went wrong", details: err.message });
    }
  },
);

// POST /update-bank-details-by-empid
app.post(
  "/update-employee-bank-details-v2",
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });

      const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
      const rows = xlsx.utils.sheet_to_json(
        workbook.Sheets[workbook.SheetNames[0]],
      );

      const inputPayload = [];
      const skipped = [];

      for (const row of rows) {
        const empId = parseInt(row["emp_id"]);
        const bankAccountNumber =
          row["bank_account_number"]?.toString().trim() || null;
        const ifscCode = row["ifsc_code"]?.toString().trim() || null;
        const bankName = row["bank_name"]?.toString().trim() || null;

        if (isNaN(empId) || (!bankAccountNumber && !ifscCode && !bankName)) {
          skipped.push({
            empId,
            reason: isNaN(empId)
              ? "Missing or invalid emp_id"
              : "All bank fields are empty",
          });
          continue;
        }
        inputPayload.push({ empId, bankAccountNumber, ifscCode, bankName });
      }

      if (inputPayload.length === 0)
        return res.json({
          message: "No valid rows to process",
          summary: { totalRows: rows.length, skipped: skipped.length },
          skippedDetails: skipped,
        });

      const allEmpIds = inputPayload.map((r) => r.empId);
      const employees = await Employee.findAll({
        where: { employee_id: { [Op.in]: allEmpIds } },
        attributes: ["employee_id", "candidate_id"],
        raw: true,
      });

      const empMap = new Map(
        employees.map((e) => [e.employee_id, e.candidate_id]),
      );

      const updatePayload = [];
      const notFound = [];
      for (const r of inputPayload) {
        const candidateId = empMap.get(r.empId);
        if (!candidateId) {
          notFound.push({ empId: r.empId, reason: "emp_id not found in DB" });
          continue;
        }
        updatePayload.push({ ...r, candidateId });
      }

      let totalUpdatedOnboarding = 0,
        totalUpdatedProfile = 0;
      if (updatePayload.length > 0) {
        const bindParams = [
          updatePayload.map((r) => r.candidateId),
          updatePayload.map((r) => r.bankAccountNumber),
          updatePayload.map((r) => r.ifscCode),
          updatePayload.map((r) => r.bankName),
        ];
        const sql = (table) => `
        UPDATE cs_in.${table} AS t
        SET bank_account_number = COALESCE(v.bank_account_number, t.bank_account_number),
            bank_ifsc_code = COALESCE(v.bank_ifsc_code, t.bank_ifsc_code),
            bank_name = COALESCE(v.bank_name, t.bank_name)
        FROM unnest($1::int[], $2::text[], $3::text[], $4::text[]) AS v(candidate_id, bank_account_number, bank_ifsc_code, bank_name)
        WHERE t.candidate_id = v.candidate_id`;

        const [, metaOn] = await sequelize.query(
          sql("bank_master_onboarding"),
          { bind: bindParams },
        );
        totalUpdatedOnboarding = metaOn?.rowCount ?? 0;
        const [, metaPr] = await sequelize.query(sql("bank_master_profile"), {
          bind: bindParams,
        });
        totalUpdatedProfile = metaPr?.rowCount ?? 0;
      }

      // INSERT for candidates with no existing record in each table
      const allCandidateIds = updatePayload.map((r) => r.candidateId);
      let totalInsertedOnboarding = 0,
        totalInsertedProfile = 0;

      for (const [tableName, setInserted] of [
        [
          "bank_master_onboarding",
          (n) => {
            totalInsertedOnboarding = n;
          },
        ],
        [
          "bank_master_profile",
          (n) => {
            totalInsertedProfile = n;
          },
        ],
      ]) {
        const [existingRows] = await sequelize.query(
          `SELECT candidate_id FROM cs_in.${tableName} WHERE candidate_id = ANY($1::int[])`,
          { bind: [allCandidateIds] },
        );
        const existingSet = new Set(existingRows.map((r) => r.candidate_id));
        const seenIds = new Set();
        const toInsert = updatePayload.filter((r) => {
          if (existingSet.has(r.candidateId) || seenIds.has(r.candidateId))
            return false;
          seenIds.add(r.candidateId);
          return true;
        });

        let inserted = 0;
        const CHUNK_SIZE = 1000;
        for (let i = 0; i < toInsert.length; i += CHUNK_SIZE) {
          const chunk = toInsert.slice(i, i + CHUNK_SIZE);
          const values = chunk
            .map(
              (_, idx) =>
                `($${idx * 4 + 1}::int, $${idx * 4 + 2}, $${idx * 4 + 3}, $${idx * 4 + 4}, NOW(), NOW())`,
            )
            .join(", ");
          const params = chunk.flatMap((r) => [
            r.candidateId,
            r.bankAccountNumber,
            r.ifscCode,
            r.bankName,
          ]);
          const [, meta] = await sequelize.query(
            `INSERT INTO cs_in.${tableName} (candidate_id, bank_account_number, bank_ifsc_code, bank_name, "createdAt", "updatedAt") VALUES ${values}`,
            { bind: params },
          );
          inserted += meta?.rowCount ?? 0;
        }
        setInserted(inserted);
      }

      res.json({
        message: "Bank details update completed",
        summary: {
          totalRows: rows.length,
          validRows: updatePayload.length,
          updatedInOnboarding: totalUpdatedOnboarding,
          insertedInOnboarding: totalInsertedOnboarding,
          updatedInProfile: totalUpdatedProfile,
          insertedInProfile: totalInsertedProfile,
          notFound: notFound.length,
          skipped: skipped.length,
        },
        notFoundDetails: notFound,
        skippedDetails: skipped,
      });
    } catch (err) {
      console.error("Error updating bank details:", err);
      res
        .status(500)
        .json({ error: "Something went wrong", details: err.message });
    }
  },
);

// POST /update-employee-bank-details-v3
// Excel columns: employee_code, corporation_id, legal_entity_id, bank_account_number, ifsc_code, bank_name, branch_name
app.post(
  "/update-employee-bank-details-v3",
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });

      const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
      const rows = xlsx.utils.sheet_to_json(
        workbook.Sheets[workbook.SheetNames[0]],
      );

      const inputPayload = [];
      const skipped = [];

      for (const row of rows) {
        const employeeCode = row["employee_code"]?.toString().trim();
        const corporationId = parseInt(row["corporation_id"]);
        const legalEntityId = parseInt(row["legal_entity_id"]);
        const bankAccountNumber =
          row["bank_account_number"]?.toString().trim() || null;
        const ifscCode = row["ifsc_code"]?.toString().trim() || null;
        const bankName = row["bank_name"]?.toString().trim() || null;
        const bankBranch = row["branch_name"]?.toString().trim() || null;

        if (!employeeCode || isNaN(corporationId) || isNaN(legalEntityId)) {
          skipped.push({
            employeeCode,
            reason: "Missing employee_code / corporation_id / legal_entity_id",
          });
          continue;
        }
        if (!bankAccountNumber && !ifscCode && !bankName && !bankBranch) {
          skipped.push({ employeeCode, reason: "All bank fields are empty" });
          continue;
        }
        inputPayload.push({
          employeeCode,
          corporationId,
          legalEntityId,
          bankAccountNumber,
          ifscCode,
          bankName,
          bankBranch,
        });
      }

      if (inputPayload.length === 0)
        return res.json({
          message: "No valid rows to process",
          summary: { totalRows: rows.length, skipped: skipped.length },
          skippedDetails: skipped,
        });

      const allCodes = inputPayload.map((r) => r.employeeCode);
      const employees = await Employee.findAll({
        where: { employee_code: { [Op.in]: allCodes } },
        attributes: [
          "employee_code",
          "corporation_id",
          "legal_entity_id",
          "candidate_id",
        ],
        raw: true,
      });

      const empMap = new Map(
        employees.map((e) => [
          `${e.employee_code}_${e.corporation_id}_${e.legal_entity_id}`,
          e.candidate_id,
        ]),
      );

      const updatePayload = [];
      const notFound = [];
      for (const r of inputPayload) {
        const key = `${r.employeeCode}_${r.corporationId}_${r.legalEntityId}`;
        const candidateId = empMap.get(key);
        if (!candidateId) {
          const codeExists = employees.find(
            (e) => e.employee_code === r.employeeCode,
          );
          notFound.push({
            employeeCode: r.employeeCode,
            reason: codeExists
              ? `corp/legal mismatch — DB has corporation_id:${codeExists.corporation_id} legal_entity_id:${codeExists.legal_entity_id}`
              : "employee_code not found in DB",
          });
          continue;
        }
        updatePayload.push({ ...r, candidateId });
      }

      let totalUpdatedOnboarding = 0,
        totalUpdatedProfile = 0;
      if (updatePayload.length > 0) {
        const bindParams = [
          updatePayload.map((r) => r.candidateId),
          updatePayload.map((r) => r.bankAccountNumber),
          updatePayload.map((r) => r.ifscCode),
          updatePayload.map((r) => r.bankName),
          updatePayload.map((r) => r.bankBranch),
        ];
        const sql = (table) => `
        UPDATE cs_in.${table} AS t
        SET bank_account_number = v.bank_account_number, bank_ifsc_code = v.bank_ifsc_code, bank_name = v.bank_name, bank_branch = v.bank_branch
        FROM unnest($1::int[], $2::text[], $3::text[], $4::text[], $5::text[]) AS v(candidate_id, bank_account_number, bank_ifsc_code, bank_name, bank_branch)
        WHERE t.candidate_id = v.candidate_id`;

        const [, metaOn] = await sequelize.query(
          sql("bank_master_onboarding"),
          { bind: bindParams },
        );
        totalUpdatedOnboarding = metaOn?.rowCount ?? 0;
        const [, metaPr] = await sequelize.query(sql("bank_master_profile"), {
          bind: bindParams,
        });
        totalUpdatedProfile = metaPr?.rowCount ?? 0;
      }

      res.json({
        message: "Bank details update completed",
        summary: {
          totalRows: rows.length,
          validRows: updatePayload.length,
          updatedInOnboarding: totalUpdatedOnboarding,
          updatedInProfile: totalUpdatedProfile,
          notFound: notFound.length,
          skipped: skipped.length,
        },
        notFoundDetails: notFound,
        skippedDetails: skipped,
      });
    } catch (err) {
      console.error("Error updating bank details v3:", err);
      res
        .status(500)
        .json({ error: "Something went wrong", details: err.message });
    }
  },
);

// POST /update-pan-by-empid
app.post(
  "/update-employee-pan-details-v2",
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });

      const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
      const rows = xlsx.utils.sheet_to_json(
        workbook.Sheets[workbook.SheetNames[0]],
      );

      const inputPayload = [];
      const skipped = [];

      for (const row of rows) {
        const empId = parseInt(row["emp_id"]);
        const panNumber = row["pan_number"]?.toString().trim() || null;

        if (isNaN(empId) || !panNumber) {
          skipped.push({
            empId,
            reason: isNaN(empId)
              ? "Missing or invalid emp_id"
              : "pan_number is empty",
          });
          continue;
        }
        inputPayload.push({ empId, panNumber });
      }

      if (inputPayload.length === 0)
        return res.json({
          message: "No valid rows to process",
          summary: { totalRows: rows.length, skipped: skipped.length },
          skippedDetails: skipped,
        });

      const allEmpIds = inputPayload.map((r) => r.empId);
      const employees = await Employee.findAll({
        where: { employee_id: { [Op.in]: allEmpIds } },
        attributes: ["employee_id", "candidate_id"],
        raw: true,
      });

      const empMap = new Map(
        employees.map((e) => [e.employee_id, e.candidate_id]),
      );

      const updatePayload = [];
      const notFound = [];
      for (const r of inputPayload) {
        const candidateId = empMap.get(r.empId);
        if (!candidateId) {
          notFound.push({ empId: r.empId, reason: "emp_id not found in DB" });
          continue;
        }
        updatePayload.push({ ...r, candidateId });
      }

      let totalUpdatedOnboarding = 0,
        totalUpdatedProfile = 0;
      if (updatePayload.length > 0) {
        const bindParams = [
          updatePayload.map((r) => r.candidateId),
          updatePayload.map((r) => r.panNumber),
        ];
        const sql = (table) => `
        UPDATE cs_in.${table} AS t SET pan_number = v.pan_number
        FROM unnest($1::int[], $2::text[]) AS v(candidate_id, pan_number)
        WHERE t.candidate_id = v.candidate_id`;

        const [, metaOn] = await sequelize.query(sql("pan_master_onboarding"), {
          bind: bindParams,
        });
        totalUpdatedOnboarding = metaOn?.rowCount ?? 0;
        const [, metaPr] = await sequelize.query(sql("pan_master_profile"), {
          bind: bindParams,
        });
        totalUpdatedProfile = metaPr?.rowCount ?? 0;
      }

      // INSERT for candidates with no existing record in each table
      const allCandidateIds = updatePayload.map((r) => r.candidateId);
      let totalInsertedOnboarding = 0,
        totalInsertedProfile = 0;

      for (const [tableName, setInserted] of [
        [
          "pan_master_onboarding",
          (n) => {
            totalInsertedOnboarding = n;
          },
        ],
        [
          "pan_master_profile",
          (n) => {
            totalInsertedProfile = n;
          },
        ],
      ]) {
        const [existingRows] = await sequelize.query(
          `SELECT candidate_id FROM cs_in.${tableName} WHERE candidate_id = ANY($1::int[])`,
          { bind: [allCandidateIds] },
        );
        const existingSet = new Set(existingRows.map((r) => r.candidate_id));
        const seenIds = new Set();
        const toInsert = updatePayload.filter((r) => {
          if (existingSet.has(r.candidateId) || seenIds.has(r.candidateId))
            return false;
          seenIds.add(r.candidateId);
          return true;
        });

        let inserted = 0;
        const CHUNK_SIZE = 1000;
        for (let i = 0; i < toInsert.length; i += CHUNK_SIZE) {
          const chunk = toInsert.slice(i, i + CHUNK_SIZE);
          const values = chunk
            .map(
              (_, idx) =>
                `($${idx * 2 + 1}::int, $${idx * 2 + 2}, NOW(), NOW())`,
            )
            .join(", ");
          const params = chunk.flatMap((r) => [r.candidateId, r.panNumber]);
          const [, meta] = await sequelize.query(
            `INSERT INTO cs_in.${tableName} (candidate_id, pan_number, "createdAt", "updatedAt") VALUES ${values}`,
            { bind: params },
          );
          inserted += meta?.rowCount ?? 0;
        }
        setInserted(inserted);
      }

      res.json({
        message: "PAN update completed",
        summary: {
          totalRows: rows.length,
          validRows: updatePayload.length,
          updatedInOnboarding: totalUpdatedOnboarding,
          insertedInOnboarding: totalInsertedOnboarding,
          updatedInProfile: totalUpdatedProfile,
          insertedInProfile: totalInsertedProfile,
          notFound: notFound.length,
          skipped: skipped.length,
        },
        notFoundDetails: notFound,
        skippedDetails: skipped,
      });
    } catch (err) {
      console.error("Error updating PAN:", err);
      res
        .status(500)
        .json({ error: "Something went wrong", details: err.message });
    }
  },
);

app.post("/send-esic-bulk-email", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
    const rows = xlsx.utils.sheet_to_json(
      workbook.Sheets[workbook.SheetNames[0]],
    );

    const empIds = rows
      .map((r) => parseInt(r["employee_id"]))
      .filter((id) => !isNaN(id));

    if (empIds.length === 0)
      return res
        .status(400)
        .json({ error: "No valid employee_id found in file" });

    const employees = await Employee.findAll({
      where: { employee_id: { [Op.in]: empIds } },
      attributes: ["employee_id", "first_name", "work_email", "personal_email"],
      raw: true,
    });

    const empMap = new Map(employees.map((e) => [e.employee_id, e]));

    // Pre-read and base64-encode all attachments once — reused for every email
    const ATTACHMENTS = [
      "./Aadhaar_Seeding.pdf",
      "./ESIC_Guidelines.pdf",
      "./ESIC_Health_Connect_APP_Manual_IP.pdf",
      "./Standard_Requirement_Updation_ESIC_Card.pdf",
    ].map((filePath) => ({
      filename: path.basename(filePath),
      content: fs.readFileSync(path.resolve(filePath)).toString("base64"),
      mimeType: "application/pdf",
    }));

    const SUBJECT = "ESIC Health Connect";
    const HTML_BODY = `<p>Dear Employee,</p><p>This is to inform you that a ESIC Health Connect Document has been published in Veytan. Kindly Check</p><div>Best Regards,</div><div>Human Resources</div><div>IDFC FIRST Bharat Limited</div>`;

    // Respond immediately
    res.json({
      message: "ESIC bulk email process started",
      summary: { totalRows: rows.length, validEmployeeIds: empIds.length },
    });

    // Background processing — does not block the response
    const sent = [],
      failed = [],
      notFound = [];
    for (const empId of empIds) {
      const emp = empMap.get(empId);
      if (!emp) {
        notFound.push(empId);
        continue;
      }

      const toEmail = emp.personal_email?.trim() || emp.work_email?.trim();
      if (!toEmail) {
        failed.push({ empId, reason: "no email address on record" });
        continue;
      }

      try {
        await sendRawEmail({
          to: [toEmail],
          replyTo: ["apps@veytan.com"],
          subject: SUBJECT,
          htmlBody: HTML_BODY,
          attachments: ATTACHMENTS,
        });
        sent.push(empId);
        console.log(
          `[${sent.length}/${empIds.length}] Sent empId:${empId} → ${toEmail}`,
        );
        //await sleep(25);
      } catch (err) {
        console.error(`Failed empId:${empId} → ${toEmail}: ${err.message}`);
        failed.push({ empId, reason: err.message });
      }
    }
    console.log(
      `ESIC email job done — sent:${sent.length} failed:${failed.length} notFound:${notFound.length}`,
    );
  } catch (err) {
    console.error("Error sending ESIC bulk email:", err);
    res
      .status(500)
      .json({ error: "Something went wrong", details: err.message });
  }
});

// POST /upload-other-documents-zip
// ZIP structure: folders named "Name-FSCode/" containing documents, e.g. "Chandravadan-FS50107/doc.pdf"
// Employee code extracted from folder name: last segment after "-", strip leading letters → "50107"
const DOCUMENT_TYPE_ID = 71;
const S3_UPLOAD_CONCURRENCY = 15;

// Handles filename patterns:
//   FS50107  → strip leading letters → 50107
//   50107    → pure digits           → 50107
//   60107(1) → skip (returns null)
function extractEmployeeCode(label) {
  if (label.includes("(")) return null;
  const match = label.match(/(\d+)/);
  return match ? match[1] : null;
}

app.post(
  "/upload-other-documents-zip",
  upload.single("file"),
  async (req, res) => {
    if (!req.file)
      return res.status(400).json({ error: "No ZIP file uploaded" });

    const createdBy = parseInt(req.body?.created_by) || null;
    const corporationId = 3;
    const legalEntityId = 1001;

    if (isNaN(corporationId) || isNaN(legalEntityId)) {
      return res
        .status(400)
        .json({ error: "corporation_id and legal_entity_id are required" });
    }

    const outerDirectory = await unzipper.Open.buffer(req.file.buffer);
    const allEntries = outerDirectory.files.filter(
      (e) => !e.path.endsWith("/"),
    );
    const innerZipEntries = allEntries.filter(
      (e) => path.extname(e.path).toLowerCase() === ".zip",
    );

    const entryMeta = [];

    if (innerZipEntries.length > 0) {
      // BULK mode: outer ZIP contains per-employee inner ZIPs
      // master.zip → Chandravadan-FS50107.zip → doc1.pdf, doc2.pdf
      for (const innerZipEntry of innerZipEntries) {
        const label = path.basename(innerZipEntry.path, ".zip"); // "Chandravadan-FS50107"
        const employeeCode = extractEmployeeCode(label);
        const innerBuffer = await innerZipEntry.buffer();
        const innerDir = await unzipper.Open.buffer(innerBuffer);
        const innerFiles = innerDir.files.filter((e) => !e.path.endsWith("/"));
        for (const fileEntry of innerFiles) {
          entryMeta.push({ entry: fileEntry, topSegment: label, employeeCode });
        }
      }
    } else {
      // SINGLE mode: ZIP filename is the employee label, all files inside belong to them
      // Chandravadan-FS50107.zip → doc1.pdf, doc2.pdf
      const label = path.basename(req.file.originalname, ".zip");
      const employeeCode = extractEmployeeCode(label);
      for (const fileEntry of allEntries) {
        entryMeta.push({ entry: fileEntry, topSegment: label, employeeCode });
      }
    }

    // Batch employee lookup — one query for all unique codes
    const uniqueCodes = [
      ...new Set(entryMeta.map((m) => m.employeeCode).filter(Boolean)),
    ];
    const employees = await Employee.findAll({
      where: {
        employee_code: { [Op.in]: uniqueCodes },
        corporation_id: corporationId,
        legal_entity_id: legalEntityId,
      },
      attributes: ["employee_code", "candidate_id"],
      raw: true,
    });
    const empMap = new Map(
      employees.map((e) => [e.employee_code, e.candidate_id]),
    );

    const recognizedFiles = entryMeta.filter((m) => empMap.has(m.employeeCode));
    const skipped = entryMeta
      .filter((m) => !m.employeeCode || !empMap.has(m.employeeCode))
      .map((m) => ({
        file: m.entry.path,
        reason: m.employeeCode
          ? `employee_code '${m.employeeCode}' not found`
          : "could not parse employee_code",
      }));

    // Respond immediately
    res.json({
      message: "ZIP document upload started in background",
      summary: {
        totalFiles: entryMeta.length,
        recognizedEmployees: uniqueCodes.length,
        matchedEmployees: employees.length,
        filesToProcess: recognizedFiles.length,
        skipped: skipped.length,
      },
      skippedDetails: skipped,
    });

    // Background: upload to S3 in batches, then bulk upsert into DB
    (async () => {
      console.log(
        `[zip-upload] starting — recognizedFiles:${recognizedFiles.length} skipped:${skipped.length}`,
      );

      if (recognizedFiles.length === 0) {
        console.log(
          "[zip-upload] no files to process — check employee code extraction and DB lookup",
        );
        return;
      }

      const uploaded = [],
        failed = [];
      const filesByCandidateId = new Map();

      for (let i = 0; i < recognizedFiles.length; i += S3_UPLOAD_CONCURRENCY) {
        const batch = recognizedFiles.slice(i, i + S3_UPLOAD_CONCURRENCY);
        await Promise.all(
          batch.map(async ({ entry, employeeCode }) => {
            const filename = path.basename(entry.path);
            const ext = path.extname(filename);
            const candidateId = empMap.get(employeeCode);
            console.log(
              `[zip-upload] processing file:${filename} emp:${employeeCode} candidateId:${candidateId}`,
            );
            try {
              const buffer = await entry.buffer();
              const fileId = uuidv4();
              const s3Key = `Employee_Document/Personal_Documents/Other_Documents/${fileId}${ext}`;
              const mimeType =
                mime.lookup(filename) || "application/octet-stream";
              const fileSizeBytes = buffer.length;

              const fileUrl = await uploadToS3(buffer, s3Key, mimeType);
              const presignedUrl = await getPresignedURL(s3Key);
              console.log(`[zip-upload] S3 uploaded: ${s3Key}`);

              const fileDetails = {
                file_id: fileId,
                file_url: fileUrl,
                file_path: s3Key,
                file_name: filename,
                file_size: fileSizeBytes / 1024,
                file_size_in_bytes: fileSizeBytes,
                file_type: mimeType,
                presigned_url: presignedUrl,
              };

              if (!filesByCandidateId.has(candidateId))
                filesByCandidateId.set(candidateId, []);
              filesByCandidateId.get(candidateId).push(fileDetails);
              uploaded.push({ file: entry.path, employeeCode, candidateId });
            } catch (err) {
              console.error(
                `[zip-upload] S3 failed file:${filename} — ${err.message}`,
              );
              failed.push({
                file: entry.path,
                employeeCode,
                reason: err.message,
              });
            }
          }),
        );
      }

      console.log(
        `[zip-upload] S3 done — uploaded:${uploaded.length} failed:${failed.length}`,
      );

      // Bulk DB upsert — load all existing records for affected candidates in one query
      const allCandidateIds = [...filesByCandidateId.keys()];
      console.log(
        `[zip-upload] DB upsert for ${allCandidateIds.length} candidates`,
      );
      for (const DocModel of [
        EmployeeOtherDocuments,
        EmployeeOtherDocumentsProfile,
      ]) {
        const existingRecords = await DocModel.findAll({
          where: {
            candidate_id: { [Op.in]: allCandidateIds },
            document_type_id: DOCUMENT_TYPE_ID,
          },
          raw: true,
        });
        const existingMap = new Map(
          existingRecords.map((r) => [r.candidate_id, r]),
        );

        const toCreate = [],
          toUpdate = [];
        for (const [candidateId, newFiles] of filesByCandidateId) {
          const existing = existingMap.get(candidateId);
          if (existing) {
            const merged = [
              ...(Array.isArray(existing.file_url) ? existing.file_url : []),
              ...newFiles,
            ];
            toUpdate.push({ id: existing.id, file_url: merged });
          } else {
            toCreate.push({
              candidate_id: candidateId,
              document_type_id: DOCUMENT_TYPE_ID,
              file_url: newFiles,
              created_by: createdBy,
              updated_by: createdBy,
              is_completed: false,
            });
          }
        }

        if (toCreate.length > 0) await DocModel.bulkCreate(toCreate);
        for (const r of toUpdate) {
          await DocModel.update(
            { file_url: r.file_url, updated_by: createdBy },
            { where: { id: r.id } },
          );
        }
      }

      console.log(
        `[upload-other-documents-zip] done — uploaded:${uploaded.length} failed:${failed.length} skipped:${skipped.length}`,
      );
    })().catch((err) =>
      console.error(
        "[upload-other-documents-zip] background error:",
        err.message,
      ),
    );
  },
);

// POST /upload-pan-documents-zip
// ZIP contains files named like "1-UGYPS3450Q_Q4_2026-27.pdf"
// Extracts PAN number via regex, looks up candidate_id from pan_master_onboarding
// Uploads to S3 and upserts into employee_other_documents + employee_other_documents_profile
// Body: document_type_id (required), created_by (optional)

const PAN_REGEX = /[A-Z]{5}[0-9]{4}[A-Z]/;

function extractPanNumber(filename) {
  const match = path
    .basename(filename, path.extname(filename))
    .match(PAN_REGEX);
  return match ? match[0] : null;
}

app.post(
  "/upload-pan-documents-zip",
  upload.single("file"),
  async (req, res) => {
    if (!req.file)
      return res.status(400).json({ error: "No ZIP file uploaded" });

    const documentTypeId = 71;
    const createdBy = parseInt(req.body.created_by) || null;

    if (isNaN(documentTypeId))
      return res.status(400).json({ error: "document_type_id is required" });

    // Parse ZIP — flat structure, no nested ZIPs
    const directory = await unzipper.Open.buffer(req.file.buffer);
    const allEntries = directory.files.filter((e) => !e.path.endsWith("/"));

    // Extract PAN from each filename
    const entryMeta = allEntries.map((entry) => ({
      entry,
      filename: path.basename(entry.path),
      panNumber: extractPanNumber(entry.path),
    }));

    const invalidEntries = entryMeta.filter((m) => !m.panNumber);
    const validEntries = entryMeta.filter((m) => m.panNumber);

    // Batch lookup candidate_ids from pan_master_profile by pan_number
    const uniquePans = [...new Set(validEntries.map((m) => m.panNumber))];
    const [panRows] = await sequelize.query(
      `SELECT pan_number, candidate_id FROM cs_in.pan_master_profile WHERE pan_number = ANY($1::text[])`,
      { bind: [uniquePans] },
    );
    const panMap = new Map(panRows.map((r) => [r.pan_number, r.candidate_id]));

    const recognizedEntries = validEntries.filter((m) =>
      panMap.has(m.panNumber),
    );
    const skipped = [
      ...invalidEntries.map((m) => ({
        file: m.filename,
        reason: "PAN number not found in filename",
      })),
      ...validEntries
        .filter((m) => !panMap.has(m.panNumber))
        .map((m) => ({
          file: m.filename,
          reason: `PAN '${m.panNumber}' not found in pan_master_profile — skipped`,
        })),
    ];

    // Respond immediately
    res.json({
      message: "PAN document upload started in background",
      summary: {
        totalFiles: allEntries.length,
        filesToProcess: recognizedEntries.length,
        skipped: skipped.length,
      },
      skippedDetails: skipped,
    });

    // Background: upload to S3, then upsert into document tables
    (async () => {
      console.log(
        `[pan-zip-upload] starting — files:${recognizedEntries.length} skipped:${skipped.length}`,
      );

      const uploaded = [],
        failed = [];
      const filesByCandidateId = new Map();

      for (
        let i = 0;
        i < recognizedEntries.length;
        i += S3_UPLOAD_CONCURRENCY
      ) {
        const batch = recognizedEntries.slice(i, i + S3_UPLOAD_CONCURRENCY);
        await Promise.all(
          batch.map(async ({ entry, filename, panNumber }) => {
            const ext = path.extname(filename);
            const candidateId = panMap.get(panNumber);
            try {
              const buffer = await entry.buffer();
              const fileId = uuidv4();
              const s3Key = `Employee_Document/Personal_Documents/PAN_Documents/${fileId}${ext}`;
              const mimeType =
                mime.lookup(filename) || "application/octet-stream";
              const fileSizeBytes = buffer.length;

              const fileUrl = await uploadToS3(buffer, s3Key, mimeType);
              const presignedUrl = await getPresignedURL(s3Key);

              const fileDetails = {
                file_id: fileId,
                file_url: fileUrl,
                file_path: s3Key,
                file_name: filename,
                file_size: fileSizeBytes / 1024,
                file_size_in_bytes: fileSizeBytes,
                file_type: mimeType,
                presigned_url: presignedUrl,
              };

              if (!filesByCandidateId.has(candidateId))
                filesByCandidateId.set(candidateId, []);
              filesByCandidateId.get(candidateId).push(fileDetails);
              uploaded.push({ file: filename, panNumber, candidateId });
              console.log(
                `[pan-zip-upload] uploaded: ${filename} → candidateId:${candidateId}`,
              );
            } catch (err) {
              console.error(
                `[pan-zip-upload] S3 failed: ${filename} — ${err.message}`,
              );
              failed.push({ file: filename, panNumber, reason: err.message });
            }
          }),
        );
      }

      console.log(
        `[pan-zip-upload] S3 done — uploaded:${uploaded.length} failed:${failed.length}`,
      );

      // Bulk DB upsert into both document tables
      const allCandidateIds = [...filesByCandidateId.keys()];
      for (const DocModel of [
        EmployeeOtherDocuments,
        EmployeeOtherDocumentsProfile,
      ]) {
        const existingRecords = await DocModel.findAll({
          where: {
            candidate_id: { [Op.in]: allCandidateIds },
            document_type_id: documentTypeId,
          },
          raw: true,
        });
        const existingMap = new Map(
          existingRecords.map((r) => [r.candidate_id, r]),
        );

        const toCreate = [],
          toUpdate = [];
        for (const [candidateId, newFiles] of filesByCandidateId) {
          const existing = existingMap.get(candidateId);
          if (existing) {
            toUpdate.push({
              id: existing.id,
              file_url: [
                ...(Array.isArray(existing.file_url) ? existing.file_url : []),
                ...newFiles,
              ],
            });
          } else {
            toCreate.push({
              candidate_id: candidateId,
              document_type_id: documentTypeId,
              file_url: newFiles,
              created_by: createdBy,
              updated_by: createdBy,
              is_completed: false,
            });
          }
        }

        if (toCreate.length > 0) await DocModel.bulkCreate(toCreate);
        for (const r of toUpdate) {
          await DocModel.update(
            { file_url: r.file_url, updated_by: createdBy },
            { where: { id: r.id } },
          );
        }
      }

      console.log(
        `[pan-zip-upload] done — uploaded:${uploaded.length} failed:${failed.length} skipped:${skipped.length}`,
      );
    })().catch((err) =>
      console.error("[pan-zip-upload] background error:", err.message),
    );
  },
);

// ---------------------------------------------------------------------------
// POST /migrate-candidate-form-configs
// For the 14 hardcoded candidates:
//   form 34  → cs_in.aadhar_master_profile
//   form 1   → cs_in.pan_master_profile
//   form 67  → cs_in.bank_master_profile
//   form 100 → global.education_details_profile (per education_type_id)
//   form 265 → custom_fields.candidate_custom_form_config (form_id=661)
// ---------------------------------------------------------------------------
app.post("/migrate-candidate-form-configs", async (_req, res) => {
  const CANDIDATE_IDS = [403158];

  const form661Schema = [
    {
      type: "singleSelect",
      label: "Marital Status",
      uniqueName: "marital_status",
    },
    {
      type: "attachment",
      label: "Nominee's Photograph",
      uniqueName: "nominee's_photograph",
    },
  ];

  // Helper: get a field value by uniqueName from a fields array
  const fv = (fields, name) =>
    (fields.find((f) => f.uniqueName === name) || {}).value ?? null;

  (async () => {
    try {
      const stats = { aadhar: 0, pan: 0, bank: 0, edu: 0, form661: 0 };

      // Fetch all 14 candidates at once (small fixed set)
      const candidates = await CandidateDetails.findAll({
        where: { id: { [Op.in]: CANDIDATE_IDS } },
        attributes: ["id", "additional_form"],
      });
      console.log(`[migrate] fetched ${candidates.length} candidates`);

      const ids = candidates.map((c) => c.id);

      // Fetch employee records for fallback — some candidates have data in
      // employee.employee.additional_info instead of candidates.additional_form
      const employeeRecords = await Employee.findAll({
        where: { candidate_id: { [Op.in]: ids } },
        attributes: ["candidate_id", "additional_info"],
      });
      const employeeInfoMap = new Map(
        employeeRecords.map((e) => [e.candidate_id, e.additional_info]),
      );

      // ── helpers ──────────────────────────────────────────────────────────
      // Extract a field value from a form's fields array
      // Build mapped row from a form's fields using { formUniqueName: dbColumn }
      const mapFields = (fields, mapping) => {
        const row = {};
        for (const [uname, col] of Object.entries(mapping)) {
          row[col] = fv(fields, uname);
        }
        return row;
      };

      // Generic upsert for a single-record-per-candidate table
      const upsertProfile = async (Model, rows, lookupCol = "candidate_id") => {
        if (rows.length === 0) return { inserted: 0, updated: 0 };
        const existing = await Model.findAll({
          where: { [lookupCol]: { [Op.in]: rows.map((r) => r[lookupCol]) } },
          attributes: ["id", lookupCol],
        });
        const existingMap = new Map(existing.map((r) => [r[lookupCol], r.id]));
        const toInsert = [];
        let updated = 0;
        for (const row of rows) {
          const existId = existingMap.get(row[lookupCol]);
          if (existId) {
            await Model.update(row, { where: { id: existId } });
            updated++;
          } else {
            toInsert.push(row);
          }
        }
        if (toInsert.length > 0) await Model.bulkCreate(toInsert);
        return { inserted: toInsert.length, updated };
      };

      // ── Form 34 → aadhar_master_profile ──────────────────────────────────
      const aadharRows = [];
      const panRows = [];
      const bankRows = [];
      const eduRows = []; // { candidate_id, education_type_id, ... }
      const customFormInserts = []; // { candidate_id, form_id, data } for CandidateCustomFormConfig

      for (const c of candidates) {
        // Prefer candidates.additional_form; fall back to employee.additional_info
        const af =
          Array.isArray(c.additional_form) && c.additional_form.length > 0
            ? c.additional_form
            : employeeInfoMap.get(c.id) || [];
        if (!Array.isArray(af) || af.length === 0) continue;

        const form = (id) => af.find((e) => e.id === id);

        // Aadhar (form 34)
        const f34 = form(34);
        if (f34?.fields) {
          aadharRows.push({
            candidate_id: c.id,
            ...mapFields(f34.fields, {
              aadhar_copy: "file_url",
              aadhar_number: "aadhar_number",
              name_as_per_aadhar: "name_as_in_aadhar",
              "father's_name": "guardian_name_as_in_aadhar",
              date_of_birth_as_per_aadhar: "dob_as_in_aadhar",
            }),
          });
        }

        // PAN (form 1)
        const f1 = form(1);
        if (f1?.fields) {
          panRows.push({
            candidate_id: c.id,
            ...mapFields(f1.fields, {
              pan_upload: "file_url",
              name_as_per_pan: "name_as_in_pan",
              "father's_name": "father_name_as_in_pan",
              pan_number: "pan_number",
              date_of_birth_as_per_pan: "dob_as_in_pan",
            }),
          });
        }

        // Bank (form 67)
        const f67 = form(67);
        if (f67?.fields) {
          bankRows.push({
            candidate_id: c.id,
            ...mapFields(f67.fields, {
              "passbook/_cancelled_cheque_upload": "file_url",
              account_holder_name: "account_holder_name",
              account_number: "bank_account_number",
              bank_name: "bank_name",
              branch_name: "bank_branch",
              ifsc_code: "bank_ifsc_code",
            }),
          });
        }

        // Education (form 100) — one row per education type
        const f100 = form(100);
        if (f100?.fields) {
          const eduTypes = [
            {
              typeId: 1,
              fileField: "10th_marksheet_upload",
              yearField: "10th_year_of_passing",
            },
            {
              typeId: 2,
              fileField: "12th_marksheet_upload",
              yearField: "12th_year_of_passing",
            },
            {
              typeId: 3,
              fileField: "graduation_upload",
              yearField: "graduation_year_of_passing",
              courseField: "degree_name",
            },
          ];
          for (const {
            typeId,
            fileField,
            yearField,
            courseField,
          } of eduTypes) {
            const fileVal = fv(f100.fields, fileField);
            if (fileVal == null) continue;
            const rawYear = fv(f100.fields, yearField);
            const yearMatch =
              rawYear != null ? String(rawYear).match(/\d{4}/) : null;
            eduRows.push({
              candidate_id: c.id,
              education_type_id: typeId,
              file_url: fileVal,
              year_of_passing: yearMatch ? parseInt(yearMatch[0]) : null,
              course: courseField ? fv(f100.fields, courseField) : null,
            });
          }
        }

        // Forms 133, 166, 199, 298, 365, 562 → CandidateCustomFormConfig (same form_id)
        for (const fid of [133, 166, 199, 298, 365, 562]) {
          const entry = form(fid);
          if (entry?.fields) {
            customFormInserts.push({
              candidate_id: c.id,
              form_id: fid,
              data: entry.fields.map((f) => ({
                type: f.type,
                label: f.label,
                value: f.value ?? null,
                uniqueName: f.uniqueName,
              })),
            });
          }
        }

        // Nominee photo (form 265) → CandidateCustomFormConfig form_id=661
        const f265 = form(265);
        if (f265?.fields) {
          const photoVal = fv(f265.fields, "nominee's_photograph");
          if (photoVal != null) {
            const data = form661Schema.map((s) => ({
              ...s,
              value: s.uniqueName === "nominee's_photograph" ? photoVal : null,
            }));
            customFormInserts.push({ candidate_id: c.id, form_id: 661, data });
          }
        }
      }

      // ── Upsert aadhar / pan / bank ────────────────────────────────────────
      const r1 = await upsertProfile(AadharMasterProfile, aadharRows);
      stats.aadhar = r1.inserted + r1.updated;
      console.log(
        `[migrate] aadhar inserted:${r1.inserted} updated:${r1.updated}`,
      );

      const r2 = await upsertProfile(PanMasterProfile, panRows);
      stats.pan = r2.inserted + r2.updated;
      console.log(
        `[migrate] pan inserted:${r2.inserted} updated:${r2.updated}`,
      );

      const r3 = await upsertProfile(BankMasterProfile, bankRows);
      stats.bank = r3.inserted + r3.updated;
      console.log(
        `[migrate] bank inserted:${r3.inserted} updated:${r3.updated}`,
      );

      // ── Education upsert (key: candidate_id + education_type_id) ──────────
      if (eduRows.length > 0) {
        const existingEdu = await EducationDetailsProfile.findAll({
          where: {
            candidate_id: { [Op.in]: ids },
            education_type_id: [1, 2, 3],
          },
          attributes: ["id", "candidate_id", "education_type_id"],
        });
        const eduMap = new Map(
          existingEdu.map((r) => [
            `${r.candidate_id}_${r.education_type_id}`,
            r.id,
          ]),
        );
        const eduInsert = [];
        let eduUpdated = 0;
        for (const row of eduRows) {
          const key = `${row.candidate_id}_${row.education_type_id}`;
          const existId = eduMap.get(key);
          if (existId) {
            await EducationDetailsProfile.update(row, {
              where: { id: existId },
            });
            eduUpdated++;
          } else {
            eduInsert.push(row);
          }
        }
        if (eduInsert.length > 0)
          await EducationDetailsProfile.bulkCreate(eduInsert);
        stats.edu = eduInsert.length + eduUpdated;
        console.log(
          `[migrate] edu inserted:${eduInsert.length} updated:${eduUpdated}`,
        );
      }

      // ── CandidateCustomFormConfig (forms 166, 298, 661) ──────────────────
      if (customFormInserts.length > 0) {
        const affectedFormIds = [
          ...new Set(customFormInserts.map((r) => r.form_id)),
        ];
        const existingCfg = await CandidateCustomFormConfig.findAll({
          where: {
            candidate_id: { [Op.in]: ids },
            form_id: { [Op.in]: affectedFormIds },
          },
          attributes: ["id", "candidate_id", "form_id"],
        });
        const existingCfgMap = new Map(
          existingCfg.map((r) => [`${r.candidate_id}_${r.form_id}`, r.id]),
        );
        const cfgInsert = [];
        let cfgUpdated = 0;
        for (const row of customFormInserts) {
          const key = `${row.candidate_id}_${row.form_id}`;
          const existId = existingCfgMap.get(key);
          if (existId) {
            await CandidateCustomFormConfig.update(
              { data: row.data },
              { where: { id: existId } },
            );
            cfgUpdated++;
          } else {
            cfgInsert.push(row);
          }
        }
        if (cfgInsert.length > 0)
          await CandidateCustomFormConfig.bulkCreate(cfgInsert);
        stats.form661 = cfgInsert.length + cfgUpdated;
        console.log(
          `[migrate] customFormConfig inserted:${cfgInsert.length} updated:${cfgUpdated}`,
        );
      }

      console.log("[migrate] done —", stats);
    } catch (err) {
      console.error("[migrate] error:", err.message);
    }
  })();

  res.json({
    message: "Migration started in background. Check server logs for progress.",
  });
});

// Form 927 schema — field definitions
const FORM_927_SCHEMA = [
  {
    type: "dropdown",
    label: "Product Name",
    subText: "",
    required: false,
    instanceId: "L-0fA4k4IQtUXnpVdiO2p",
    properties: {
      options: [
        "Commercial Vehicle Loan",
        "Commercial Durable Loan",
        "Gold Loan",
        "Kisan Credit Card",
        "Tractor Loan",
        "Used Car Loan",
        "Used Tractor Loan",
        "XSELL PL",
      ],
      multiple: false,
      placeholder: "",
      defaultValue: "",
    },
    uniqueName: "L-0fA4k4IQtUXnpVdiO2p",
  },
  {
    type: "dropdown",
    label: "Product's SPOC Name",
    subText: "",
    required: false,
    instanceId: "OdLV7UDZamC2drUQe3gWH",
    properties: {
      options: [
        "Mitali Patil",
        "Vikas Jha",
        "Komal Desai",
        "Sachin Thakur",
        "Bunny Garg",
        "Akshay",
      ],
      multiple: false,
      placeholder: "",
      defaultValue: "",
    },
    uniqueName: "OdLV7UDZamC2drUQe3gWH",
  },
  {
    type: "dropdown",
    label: "Product's SPOC Email ID ",
    subText: "",
    required: false,
    instanceId: "Xe1ito3oBJ3kC6zwc53KC",
    properties: {
      options: [
        "mitali.patil@idfcfirstbank.com",
        "vikas,jha@idfcfirstbank.com",
        "Komal.Desai@idfcfirstbank.com",
        "sachin.thakur@idfcfirstbank.com",
        "bunny.garg@idfcfirstbank.com",
        "akshay.wadwalkar@idfcfirstbank.com",
      ],
      multiple: false,
      placeholder: "",
      defaultValue: "",
    },
    uniqueName: "Xe1ito3oBJ3kC6zwc53KC",
  },
  {
    type: "dropdown",
    label: "Product Type",
    subText: "",
    required: false,
    instanceId: "P2taXOBHigwZilPna5nLy",
    properties: {
      options: ["Rural", "Urban"],
      multiple: false,
      placeholder: "",
      defaultValue: "",
    },
    uniqueName: "P2taXOBHigwZilPna5nLy",
  },
];

app.post("/import-form-927", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });

  const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
  const rows = xlsx.utils.sheet_to_json(
    workbook.Sheets[workbook.SheetNames[0]],
  );

  if (rows.length === 0)
    return res.status(400).json({ error: "Excel file is empty" });

  const inserted = [],
    updated = [],
    skipped = [];

  // candidate_id comes directly from Excel
  const allCandidateIds = [
    ...new Set(rows.map((r) => Number(r["candidate_id"])).filter(Boolean)),
  ];

  const existingRecords = await CandidateCustomFormConfig.findAll({
    where: { candidate_id: { [Op.in]: allCandidateIds }, form_id: 927 },
    attributes: ["id", "candidate_id", "data"],
    raw: true,
  });

  const existingMap = new Map(
    existingRecords.map((r) => [r.candidate_id, { id: r.id, data: r.data }]),
  );

  const BATCH_SIZE = 500;
  const toInsert = [],
    toUpdate = [];
  const seenInExcel = new Set();

  for (const row of rows) {
    const candidateId = Number(row["candidate_id"]);

    if (!candidateId) {
      skipped.push({
        row: row["candidate_id"],
        reason: "Missing or invalid candidate_id",
      });
      continue;
    }

    if (seenInExcel.has(candidateId)) continue;
    seenInExcel.add(candidateId);

    const existing = existingMap.get(candidateId);

    // Build all 4 fields from Excel (same logic for both insert and update)
    const data = FORM_927_SCHEMA.map((field) => {
      let value = null;
      if (field.uniqueName === "L-0fA4k4IQtUXnpVdiO2p")
        value = String(row["PRODUCT"] || "").trim() || null;
      if (field.uniqueName === "P2taXOBHigwZilPna5nLy")
        value = String(row["R/U"] || "").trim() || null;
      if (field.uniqueName === "OdLV7UDZamC2drUQe3gWH")
        value = String(row["SPOC"] || "").trim() || null;
      if (field.uniqueName === "Xe1ito3oBJ3kC6zwc53KC")
        value = String(row["EMAILID"] || "").trim() || null;
      return {
        type: field.type,
        label: field.label,
        value,
        uniqueName: field.uniqueName,
      };
    });

    if (existing) {
      toUpdate.push({ id: existing.id, data, candidate_id: candidateId });
    } else {
      toInsert.push({ candidate_id: candidateId, form_id: 927, data });
    }
  }

  // Batch updates — 500 at a time
  for (let i = 0; i < toUpdate.length; i += BATCH_SIZE) {
    const batch = toUpdate.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map((r) =>
        CandidateCustomFormConfig.update(
          { data: r.data },
          { where: { id: r.id } },
        ),
      ),
    );
    updated.push(...batch.map((r) => r.candidate_id));
  }

  // Batch inserts — 500 at a time
  for (let i = 0; i < toInsert.length; i += BATCH_SIZE) {
    const batch = toInsert.slice(i, i + BATCH_SIZE);
    await CandidateCustomFormConfig.bulkCreate(
      batch.map((r) => ({
        candidate_id: r.candidate_id,
        form_id: 927,
        data: r.data,
      })),
    );
    inserted.push(...batch.map((r) => r.candidate_id));
  }

  res.json({
    message: "Form 927 import complete",
    summary: {
      total: rows.length,
      inserted: inserted.length,
      updated: updated.length,
      skipped: skipped.length,
    },
    skipped,
  });
});

const FORM_928_SCHEMA = [
  {
    type: "text",
    label: "Old Employee Code",
    subText: "",
    required: false,
    instanceId: "XGYvmUv3zxtC3zsYAKky0",
    properties: {
      maxLength: 50,
      placeholder: "",
    },
    uniqueName: "old_employee_code",
  },
];

app.post("/import-form-928", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });

  const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
  const rows = xlsx.utils.sheet_to_json(
    workbook.Sheets[workbook.SheetNames[0]],
  );

  if (rows.length === 0)
    return res.status(400).json({ error: "Excel file is empty" });

  // Collect all employee codes from NEWEMPID column
  const employeeCodes = [
    ...new Set(rows.map((r) => String(r["NEWEMPID"]).trim())),
  ];

  // Lookup candidate_id by employee_code — scoped to corp 3 / legal entity 1001
  const employees = await Employee.findAll({
    where: {
      employee_code: { [Op.in]: employeeCodes },
      corporation_id: 3,
      legal_entity_id: 1001,
    },
    attributes: ["employee_code", "candidate_id"],
    raw: true,
  });
  const empMap = new Map(
    employees.map((e) => [e.employee_code, e.candidate_id]),
  );

  const inserted = [],
    updated = [],
    skipped = [];

  // Pre-fetch all existing form 928 records for these candidates in one query
  const allCandidateIds = [...empMap.values()];
  const existingRecords = await CandidateCustomFormConfig.findAll({
    where: { candidate_id: { [Op.in]: allCandidateIds }, form_id: 928 },
    attributes: ["id", "candidate_id"],
    raw: true,
  });
  const existingMap = new Map(
    existingRecords.map((r) => [r.candidate_id, r.id]),
  );

  const BATCH_SIZE = 500;
  const toInsert = [],
    toUpdate = [];
  const seenInExcel = new Set(); // track duplicates within the same file

  for (const row of rows) {
    const empCode = String(row["NEWEMPID"] || "").trim();
    const candidateId = empMap.get(empCode);

    if (!candidateId) {
      skipped.push({
        NEWEMPID: empCode,
        reason: "Employee not found in corp 3 / legal entity 1001",
      });
      continue;
    }

    if (seenInExcel.has(candidateId)) continue; // skip duplicate rows for same candidate
    seenInExcel.add(candidateId);

    const data = FORM_928_SCHEMA.map((field) => {
      let value = null;
      if (field.uniqueName === "old_employee_code")
        value = String(row["OLDEMPID"] || "").trim() || null;
      return {
        type: field.type,
        label: field.label,
        value,
        uniqueName: field.uniqueName,
      };
    });

    const existingId = existingMap.get(candidateId); // numeric id or undefined
    if (existingId) {
      toUpdate.push({
        id: existingId,
        data,
        NEWEMPID: empCode,
        candidate_id: candidateId,
      });
    } else {
      toInsert.push({
        candidate_id: candidateId,
        form_id: 928,
        data,
        NEWEMPID: empCode,
      });
    }
  }

  // Batch updates — 500 at a time
  for (let i = 0; i < toUpdate.length; i += BATCH_SIZE) {
    const batch = toUpdate.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map((r) =>
        CandidateCustomFormConfig.update(
          { data: r.data },
          { where: { id: r.id } },
        ),
      ),
    );
    updated.push(
      ...batch.map((r) => ({
        NEWEMPID: r.NEWEMPID,
        candidate_id: r.candidate_id,
      })),
    );
  }

  // Batch inserts — 500 at a time
  for (let i = 0; i < toInsert.length; i += BATCH_SIZE) {
    const batch = toInsert.slice(i, i + BATCH_SIZE);
    await CandidateCustomFormConfig.bulkCreate(
      batch.map((r) => ({
        candidate_id: r.candidate_id,
        form_id: 928,
        data: r.data,
      })),
    );
    inserted.push(
      ...batch.map((r) => ({
        NEWEMPID: r.NEWEMPID,
        candidate_id: r.candidate_id,
      })),
    );
  }

  res.json({
    message: "Form 928 import complete",
    summary: {
      total: rows.length,
      inserted: inserted.length,
      updated: updated.length,
      skipped: skipped.length,
    },
    skipped,
  });
});

const FORM_965_SCHEMA = [
  {
    type: "text",
    label: "Worksite",
    subText: "",
    required: false,
    instanceId: "Cf2DVikhv9rWRQswByJ-S",
    properties: { maxLength: 50, placeholder: "" },
    uniqueName: "Cf2DVikhv9rWRQswByJ-S",
    is_disabled: false,
  },
  {
    type: "text",
    label: "Cost Center",
    subText: "",
    required: false,
    instanceId: "rGr6t2JdUkzVm-DgJi5Q9",
    properties: { maxLength: 50, placeholder: "" },
    uniqueName: "rGr6t2JdUkzVm-DgJi5Q9",
    is_disabled: false,
  },
  {
    type: "text",
    label: "Business Unit",
    subText: "",
    required: false,
    instanceId: "PnVGAaPcV5qV2USXssnyB",
    properties: { maxLength: 50, placeholder: "" },
    uniqueName: "PnVGAaPcV5qV2USXssnyB",
    is_disabled: false,
  },
];

// POST /import-form-965
// Excel columns: employee_code, Worksite, Cost Center, Business Unit
app.post("/import-form-965", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });

  const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
  const rows = xlsx.utils.sheet_to_json(
    workbook.Sheets[workbook.SheetNames[0]],
  );
  if (rows.length === 0)
    return res.status(400).json({ error: "Excel file is empty" });

  const employeeCodes = [
    ...new Set(
      rows.map((r) => String(r["employee_code"] || "").trim()).filter(Boolean),
    ),
  ];

  const employees = await Employee.findAll({
    where: {
      employee_code: { [Op.in]: employeeCodes },
      corporation_id: 1,
      legal_entity_id: 189,
      client_corp_id: null,
      client_le_id: null,
    },
    attributes: ["employee_code", "candidate_id"],
    raw: true,
  });
  const empMap = new Map(
    employees.map((e) => [e.employee_code, e.candidate_id]),
  );

  const allCandidateIds = [...empMap.values()];
  const existingRecords = await CandidateCustomFormConfig.findAll({
    where: { candidate_id: { [Op.in]: allCandidateIds }, form_id: 965 },
    attributes: ["id", "candidate_id"],
    raw: true,
  });
  const existingMap = new Map(
    existingRecords.map((r) => [r.candidate_id, r.id]),
  );

  const BATCH_SIZE = 500;
  const toInsert = [],
    toUpdate = [],
    skipped = [],
    inserted = [],
    updated = [];
  const seenInExcel = new Set();

  for (const row of rows) {
    const empCode = String(row["employee_code"] || "").trim();
    const candidateId = empMap.get(empCode);

    if (!candidateId) {
      skipped.push({
        employee_code: empCode,
        reason: "Employee not found (corp 1 / legal entity 189)",
      });
      continue;
    }
    if (seenInExcel.has(candidateId)) continue;
    seenInExcel.add(candidateId);

    const data = FORM_965_SCHEMA.map((field) => {
      let value = null;
      if (field.uniqueName === "Cf2DVikhv9rWRQswByJ-S")
        value = String(row["Work Site"] || "").trim() || null;
      else if (field.uniqueName === "rGr6t2JdUkzVm-DgJi5Q9")
        value = String(row["Cost Center"] || "").trim() || null;
      else if (field.uniqueName === "PnVGAaPcV5qV2USXssnyB")
        value = String(row["Business Unit"] || "").trim() || null;
      return {
        type: field.type,
        label: field.label,
        value,
        uniqueName: field.uniqueName,
      };
    });

    const existingId = existingMap.get(candidateId);
    if (existingId) {
      toUpdate.push({
        id: existingId,
        data,
        employee_code: empCode,
        candidate_id: candidateId,
      });
    } else {
      toInsert.push({
        candidate_id: candidateId,
        form_id: 965,
        data,
        employee_code: empCode,
      });
    }
  }

  for (let i = 0; i < toUpdate.length; i += BATCH_SIZE) {
    const batch = toUpdate.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map((r) =>
        CandidateCustomFormConfig.update(
          { data: r.data },
          { where: { id: r.id } },
        ),
      ),
    );
    updated.push(
      ...batch.map((r) => ({
        employee_code: r.employee_code,
        candidate_id: r.candidate_id,
      })),
    );
  }

  for (let i = 0; i < toInsert.length; i += BATCH_SIZE) {
    const batch = toInsert.slice(i, i + BATCH_SIZE);
    await CandidateCustomFormConfig.bulkCreate(
      batch.map((r) => ({
        candidate_id: r.candidate_id,
        form_id: 965,
        data: r.data,
      })),
    );
    inserted.push(
      ...batch.map((r) => ({
        employee_code: r.employee_code,
        candidate_id: r.candidate_id,
      })),
    );
  }

  res.json({
    message: "Form 965 import complete",
    summary: {
      total: rows.length,
      inserted: inserted.length,
      updated: updated.length,
      skipped: skipped.length,
    },
    skipped,
  });
});

app.post("/update-client-code", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });

  const rows = xlsx.utils.sheet_to_json(
    xlsx.read(req.file.buffer, { type: "buffer" }).Sheets[
      xlsx.read(req.file.buffer, { type: "buffer" }).SheetNames[0]
    ],
  );

  if (rows.length === 0)
    return res.status(400).json({ error: "Excel file is empty" });

  const updated = [],
    skipped = [];
  const BATCH_SIZE = 500;

  // Validate rows first
  const validRows = [];
  for (const row of rows) {
    const empCode = String(row["NEWEMPID"] || "").trim();
    const clientCode = String(row["SOCODE"] || "").trim();
    if (!empCode || !clientCode) {
      skipped.push({ NEWEMPID: empCode, reason: "Missing NEWEMPID or SOCODE" });
    } else {
      validRows.push({ empCode, clientCode });
    }
  }

  // Process in batches of 500
  for (let i = 0; i < validRows.length; i += BATCH_SIZE) {
    const batch = validRows.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async ({ empCode, clientCode }) => {
        const [count] = await Employee.update(
          { client_code: clientCode },
          {
            where: {
              employee_code: empCode,
              corporation_id: 3,
              legal_entity_id: 1001,
            },
          },
        );
        return { empCode, clientCode, count };
      }),
    );
    for (const { empCode, clientCode, count } of results) {
      if (count > 0)
        updated.push({ NEWEMPID: empCode, client_code: clientCode });
      else
        skipped.push({
          NEWEMPID: empCode,
          reason: "Employee not found in corp 3 / legal entity 1001",
        });
    }
  }

  res.json({
    message: "Client code update complete",
    summary: {
      total: rows.length,
      updated: updated.length,
      skipped: skipped.length,
    },
    skipped,
  });
});

const sendOtpViaSms = async (phoneNumber, otp) => {
  const cleanPhone = String(phoneNumber).replace(/^(\+91|91)/, "");
  const message = `Welcome to Veytan HCM! Use OTP ${otp} to log in. Valid for 10 mins. - Buzzworks`;
  const url = `http://pay4sms.in/sendsms/?token=${process.env.PAY4SMS_TOKEN}&credit=2&sender=${process.env.PAY4SMS_SENDER}&message=${encodeURIComponent(message)}&number=${cleanPhone}&templateid=${process.env.PAY4SMS_TEMPLATE_ID}`;
  const response = await fetch(url);
  const text = await response.text();
  if (!response.ok) throw new Error(`SMS failed: ${text}`);
  return text;
};

app.post("/send-otp-sms", async (req, res) => {
  const { mobile } = req.body;
  if (!mobile) return res.status(400).json({ error: "mobile is required" });

  const otp = Math.floor(100000 + Math.random() * 900000).toString();

  try {
    const sms_response = await sendOtpViaSms(mobile, otp);
    res.json({ success: true, otp, mobile, sms_response });
  } catch (err) {
    console.error("[send-otp-sms] error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post(
  "/download-referral-forms-zip",
  upload.single("file"),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const rows = xlsx.utils.sheet_to_json(
      xlsx.read(req.file.buffer, { type: "buffer" }).Sheets[
        xlsx.read(req.file.buffer, { type: "buffer" }).SheetNames[0]
      ],
    );
    if (rows.length === 0)
      return res.status(400).json({ error: "Excel file is empty" });

    // Step 1: get emp_ids from excel
    const empIds = [
      ...new Set(rows.map((r) => parseInt(r["emp_id"])).filter(Boolean)),
    ];

    // Step 2: fetch candidate_ids
    const employees = await Employee.findAll({
      where: { employee_id: { [Op.in]: empIds } },
      attributes: ["employee_id", "candidate_id"],
      raw: true,
    });
    const candidateToEmpMap = new Map(
      employees.map((e) => [e.candidate_id, e.employee_id]),
    );
    const candidateIds = employees.map((e) => e.candidate_id);

    // Step 3: fetch form 298 from candidate_custom_form_config
    const formRecords = await CandidateCustomFormConfig.findAll({
      where: { candidate_id: { [Op.in]: candidateIds }, form_id: 298 },
      attributes: ["candidate_id", "data"],
      raw: true,
    });

    const zip = new JSZip();
    const skipped = [],
      added = [];

    // Step 4: for each record, find referal_form field, download from S3, add to zip
    const BATCH_SIZE = 10; // limit concurrent S3 downloads
    for (let i = 0; i < formRecords.length; i += BATCH_SIZE) {
      const batch = formRecords.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async (record) => {
          const empId = candidateToEmpMap.get(record.candidate_id);
          const fields = Array.isArray(record.data) ? record.data : [];
          const referralField = fields.find(
            (f) => f.uniqueName === "referral_form",
          );

          if (!referralField?.value) {
            skipped.push({
              emp_id: empId,
              candidate_id: record.candidate_id,
              reason: "referal_form field missing or empty",
            });
            return;
          }

          // value can be array of file objects or a single object
          const fileEntries = Array.isArray(referralField.value)
            ? referralField.value
            : [referralField.value];

          for (const fileEntry of fileEntries) {
            const s3Key = fileEntry.file_path || fileEntry.file_url;
            if (!s3Key) {
              skipped.push({
                emp_id: empId,
                reason: "No file_path in referal_form value",
              });
              continue;
            }

            try {
              // Extract key if full URL was stored
              const key = s3Key.startsWith("http")
                ? new URL(s3Key).pathname.replace(/^\//, "")
                : s3Key;

              const buffer = await downloadFromS3(key);
              const ext = path.extname(fileEntry.file_name || key) || ".pdf";
              const zipFileName = `${empId}${ext}`;
              zip.file(zipFileName, buffer);
              added.push({ emp_id: empId, file: zipFileName });
            } catch (err) {
              skipped.push({
                emp_id: empId,
                reason: `S3 download failed: ${err.message}`,
              });
            }
          }
        }),
      );
    }

    if (added.length === 0) {
      return res
        .status(404)
        .json({ message: "No referral forms found", skipped });
    }

    // Step 5: generate ZIP, upload to S3, return presigned URL
    const zipBuffer = await zip.generateAsync({
      type: "nodebuffer",
      compression: "DEFLATE",
    });
    const zipKey = `exports/referral_forms_${Date.now()}.zip`;
    await uploadToS3(zipBuffer, zipKey, "application/zip");
    const downloadUrl = await getPresignedURL(zipKey, 3600); // 1 hour expiry

    console.log(
      `[download-referral-forms-zip] added:${added.length} skipped:${skipped.length}`,
    );
    res.json({
      message: "ZIP ready",
      download_url: downloadUrl,
      summary: { added: added.length, skipped: skipped.length },
      skipped,
    });
  },
);

// POST /upload-referral-forms-zip
// Accepts a ZIP where each file is named {employee_code}.pdf (or starts with employee_code)
// Finds the employee (corporation_id=3), looks up form 298, and sets the Referral Form
// field (uniqueName: Kkgx1LpWKeXTWGE4Igj5r) only when its current value is null.
app.post(
  "/upload-referral-forms-zip",
  upload.single("file"),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const zip = await JSZip.loadAsync(req.file.buffer);
    const fileEntries = Object.values(zip.files).filter((f) => !f.dir);

    // Extract all employee codes from filenames
    const empCodeSet = new Set(
      fileEntries.map((f) => {
        const base = f.name.split("/").pop(); // strip folder prefix
        return base
          .replace(/\.pdf$/i, "")
          .split("_")[0]
          .trim();
      }),
    );
    const empCodes = [...empCodeSet];

    // Lookup employees by code, corp 3
    const employees = await Employee.findAll({
      where: {
        employee_code: { [Op.in]: empCodes },
        corporation_id: 3,
        legal_entity_id: 1001,
      },
      attributes: ["employee_code", "candidate_id"],
      raw: true,
    });
    const empMap = new Map(
      employees.map((e) => [e.employee_code, e.candidate_id]),
    );

    // Pre-fetch existing form 298 records for these candidates
    const candidateIds = [...empMap.values()];
    const formRecords = await CandidateCustomFormConfig.findAll({
      where: { candidate_id: { [Op.in]: candidateIds }, form_id: 298 },
      attributes: ["id", "candidate_id", "data"],
      raw: true,
    });
    const formMap = new Map(formRecords.map((r) => [r.candidate_id, r]));

    const updated = [],
      skipped = [],
      notFound = [];

    for (const entry of fileEntries) {
      const base = entry.name.split("/").pop();
      const empCode = base
        .replace(/\.pdf$/i, "")
        .split("_")[0]
        .trim();
      const candidateId = empMap.get(empCode);

      if (!candidateId) {
        notFound.push({ file: base, reason: "Employee not found in corp 3" });
        continue;
      }

      const formRecord = formMap.get(candidateId);
      if (!formRecord) {
        notFound.push({
          file: base,
          reason: "Form 298 record not found for candidate",
        });
        continue;
      }

      const dataArr = Array.isArray(formRecord.data) ? formRecord.data : [];
      const referralField = dataArr.find(
        (f) => f.uniqueName === "Kkgx1LpWKeXTWGE4Igj5r",
      );

      // Skip if referral form already has a value
      if (
        referralField &&
        referralField.value !== null &&
        referralField.value !== undefined
      ) {
        skipped.push({
          file: base,
          employee_code: empCode,
          reason: "Referral form already filled",
        });
        continue;
      }

      // Upload the file to S3
      const fileBuffer = Buffer.from(await entry.async("arraybuffer"));
      const fileId = uuidv4();
      const s3Key = `Custom_field/${fileId}.pdf`;
      await uploadToS3(fileBuffer, s3Key, "application/pdf");
      const fileUrl = `https://s3.ap-south-1.amazonaws.com/${process.env.S3_BUCKET}/${s3Key}`;

      const fileObj = {
        file_id: fileId,
        file_url: fileUrl,
        file_name: base,
        file_path: s3Key,
        file_size: fileBuffer.length,
        file_type: "application/pdf",
        presigned_url: fileUrl,
        file_size_in_bytes: fileBuffer.length,
      };

      // Update the data array — set referral form field value
      const updatedData = dataArr.map((f) => {
        if (f.uniqueName === "Kkgx1LpWKeXTWGE4Igj5r") {
          return { ...f, value: [fileObj] };
        }
        return f;
      });
      // If field didn't exist at all, add it
      if (!dataArr.find((f) => f.uniqueName === "Kkgx1LpWKeXTWGE4Igj5r")) {
        updatedData.push({
          type: "attachment",
          label: "Candidate Referral Form",
          value: [fileObj],
          uniqueName: "Kkgx1LpWKeXTWGE4Igj5r",
        });
      }

      await CandidateCustomFormConfig.update(
        { data: updatedData },
        { where: { id: formRecord.id } },
      );

      updated.push({
        file: base,
        employee_code: empCode,
        candidate_id: candidateId,
      });
    }

    res.json({
      message: "Upload complete",
      summary: {
        total_files: fileEntries.length,
        updated: updated.length,
        skipped: skipped.length,
        not_found: notFound.length,
      },
      skipped,
      not_found: notFound,
    });
  },
);

// task_id → form 298 uniqueName mapping
const TASK_TO_UNIQUE_NAME = {
  // 76: "umFLE8W_5pg8Fv9Iyk-Ss",
  // 78: "Z_Lc_RZdbrida2AeZ75Kr",
  // 43: "EljS6wC6CbLyBmWHGpXOT",
  // 44: "sbRvewJCB897yFrI6yIyR",
  // 45: "-tXaJUoC4FlqNq9hS0361",
  // 77: "unhR9BcWm6G8od_0OYjV_",
  // 373: "KEIKm4YiB06yd333CfUTB",
  374: "Kkgx1LpWKeXTWGE4Igj5r",
};
const UNIQUE_NAME_TO_LABEL = {
  // "umFLE8W_5pg8Fv9Iyk-Ss": "Gratuity Form F",
  // Z_Lc_RZdbrida2AeZ75Kr: "CIBIL BGV Consent Form",
  // EljS6wC6CbLyBmWHGpXOT: "EPF Composite Declaration Form 11",
  // sbRvewJCB897yFrI6yIyR: "PF Nomination Form-2",
  // "-tXaJUoC4FlqNq9hS0361": "ESIC Declaration Form",
  // unhR9BcWm6G8od_0OYjV_: "CIBIL  Declaration Form",
  // KEIKm4YiB06yd333CfUTB: "Application for Employment",
  Kkgx1LpWKeXTWGE4Igj5r: "Candidate Referral Form",
};
const TASK_IDS = Object.keys(TASK_TO_UNIQUE_NAME).map(Number);

const FORM_298_SNAPSHOT = {
  id: 298,
  fields: [
    {
      type: "attachment",
      label: "Application for Employment ",
      subText: "",
      required: true,
      instanceId: "KEIKm4YiB06yd333CfUTB",
      properties: {
        doc_type: "APPLICATION_FOR_EMPLOYMENT",
        placeholder: "",
        acceptedFileTypes: ["PDF", "Image", "Excel"],
      },
      uniqueName: "KEIKm4YiB06yd333CfUTB",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "CIBIL BGV Consent Form",
      subText: "",
      required: true,
      instanceId: "Z_Lc_RZdbrida2AeZ75Kr",
      properties: {
        doc_type: "CIBIL_CONSENT",
        placeholder: "",
        acceptedFileTypes: ["PDF", "Image"],
      },
      uniqueName: "Z_Lc_RZdbrida2AeZ75Kr",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "EPF Composite Declaration Form 11",
      subText: "",
      required: true,
      instanceId: "EljS6wC6CbLyBmWHGpXOT",
      properties: {
        doc_type: "EPF_CONPOSITE_DECLARATION_FORM",
        placeholder: "",
        acceptedFileTypes: ["PDF", "Image", "Excel"],
      },
      uniqueName: "EljS6wC6CbLyBmWHGpXOT",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "PF Nomination Form-2",
      subText: "",
      required: true,
      instanceId: "sbRvewJCB897yFrI6yIyR",
      properties: {
        doc_type: "PF_NOMINATION_FORM",
        placeholder: "",
        acceptedFileTypes: ["PDF", "Image"],
      },
      uniqueName: "sbRvewJCB897yFrI6yIyR",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "ESIC Declaration Form",
      subText: "",
      required: true,
      instanceId: "-tXaJUoC4FlqNq9hS0361",
      properties: {
        doc_type: "ESIC_DECLARATION",
        placeholder: "",
        acceptedFileTypes: ["PDF", "Image"],
      },
      uniqueName: "-tXaJUoC4FlqNq9hS0361",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "Gratuity Form F",
      subText: "",
      required: true,
      instanceId: "umFLE8W_5pg8Fv9Iyk-Ss",
      properties: {
        doc_type: "GRATUITY_FORM",
        placeholder: "",
        acceptedFileTypes: ["PDF", "Image", "Word"],
      },
      uniqueName: "umFLE8W_5pg8Fv9Iyk-Ss",
      is_disabled: false,
    },
    {
      type: "dropdown",
      label: "Candidate Type",
      subText: "",
      required: true,
      instanceId: "ZIVrrwnz8B9uernQaOgvr",
      properties: {
        options: ["Fresher ", "Experienced"],
        multiple: false,
        placeholder: "",
        defaultValue: "",
      },
      uniqueName: "ZIVrrwnz8B9uernQaOgvr",
      is_disabled: false,
    },
    {
      type: "dropdown",
      label: "Experience Letter to be submitted within",
      subText: "",
      required: true,
      instanceId: "P2oGJ8cSqehrneVv7Ua9X",
      properties: {
        options: ["30 days", "60 days", "NA"],
        multiple: false,
        placeholder: "",
        defaultValue: "",
      },
      uniqueName: "P2oGJ8cSqehrneVv7Ua9X",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "Previous Company Experience Letter",
      subText: "",
      required: false,
      instanceId: "fKJP11m6HNfETy_cON64r",
      properties: {
        doc_type: "PREVIOUS_ORG_EXPERIENCE_LETTER",
        placeholder: "",
        acceptedFileTypes: ["PDF", "Image"],
      },
      uniqueName: "fKJP11m6HNfETy_cON64r",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "Previous Company Payslips",
      subText: "",
      required: false,
      instanceId: "KtGT09LfL4Q1ve4-yLVZT",
      properties: {
        doc_type: "PREVIOUS_ORG_PAYSLIPS",
        placeholder: "",
        acceptedFileTypes: ["PDF", "Image"],
      },
      uniqueName: "KtGT09LfL4Q1ve4-yLVZT",
      is_disabled: false,
    },
    {
      type: "text",
      label: "Previous Company Name",
      subText: "",
      required: false,
      instanceId: "UJVXP56CTv--7vKCBRVeS",
      properties: { maxLength: 50, placeholder: "" },
      uniqueName: "UJVXP56CTv--7vKCBRVeS",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "CIBIL  Declaration Form",
      subText: "",
      required: true,
      instanceId: "unhR9BcWm6G8od_0OYjV_",
      properties: {
        doc_type: "CIBIL_DECLARATION_FORM",
        placeholder: "",
        acceptedFileTypes: ["PDF", "Image"],
      },
      uniqueName: "unhR9BcWm6G8od_0OYjV_",
      is_disabled: false,
    },
    {
      type: "text",
      label: "CIBIL Score",
      subText: "",
      required: false,
      instanceId: "GflZseQZlpC8AzPO45NTd",
      properties: { maxLength: 50, placeholder: "" },
      uniqueName: "GflZseQZlpC8AzPO45NTd",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "Other Documents",
      subText: "",
      required: true,
      instanceId: "q0TShJ4CgAkgYoazfuVzP",
      properties: { placeholder: "", acceptedFileTypes: ["PDF", "Image"] },
      uniqueName: "q0TShJ4CgAkgYoazfuVzP",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "Candidate Referral Form",
      subText: "",
      required: true,
      instanceId: "Kkgx1LpWKeXTWGE4Igj5r",
      properties: { placeholder: "", acceptedFileTypes: [] },
      uniqueName: "Kkgx1LpWKeXTWGE4Igj5r",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "Driving License",
      subText: "",
      required: false,
      instanceId: "7GKC0hixL2tdONdoF9iTO",
      properties: { placeholder: "", acceptedFileTypes: [] },
      uniqueName: "7GKC0hixL2tdONdoF9iTO",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "FORM VII",
      subText: "",
      required: false,
      instanceId: "EcVu-0NZGKI3GQs4ZeHYw",
      properties: { placeholder: "", acceptedFileTypes: [] },
      uniqueName: "EcVu-0NZGKI3GQs4ZeHYw",
      is_disabled: false,
    },
    {
      type: "attachment",
      label: "Referral Form",
      subText: "",
      required: false,
      instanceId: "bdvHyE0cuE3YQncMGITNB",
      properties: {
        doc_type: "REFFERAL_FORM",
        placeholder: "",
        acceptedFileTypes: ["PDF", "Image", "Word"],
      },
      uniqueName: "bdvHyE0cuE3YQncMGITNB",
      is_disabled: true,
    },
  ],
  heading: "Additional Documents",
  created_by: null,
  updated_by: null,
  visible_to: [435, 203, 436, 434, 202, 204, 37, 1],
  editable_by: [204, 434, 1, 202, 203, 435, 436, 37],
  sub_heading: "",
  display_screen: null,
  form_created_at: "2025-06-23T05:46:00.070Z",
  form_updated_at: "2026-09-30T17:29:20.293Z",
};

app.post("/migrate-task-attachments-to-form-298", async (req, res) => {
  const testCandidateId = req.query.candidate_id
    ? Number(req.query.candidate_id)
    : null;

  // 1. Read task response rows for the 8 task ids
  let taskSql = `SELECT candidate_id, task_id, attachment
                 FROM employee.employee_custom_task_response_profile
                 WHERE task_id IN (${TASK_IDS.join(",")}) AND attachment IS NOT NULL`;
  const taskReplacements = {};
  if (testCandidateId) {
    taskSql += ` AND candidate_id = :candidateId`;
    taskReplacements.candidateId = testCandidateId;
  }

  const taskRows = await sequelize.query(taskSql, {
    replacements: taskReplacements,
    type: sequelize.QueryTypes.SELECT,
  });

  if (!taskRows.length)
    return res.json({ message: "No task response rows found", updated: 0 });

  // Group by candidate_id: { candidateId -> { taskId -> attachment[] } }
  const byCandidate = new Map();
  for (const row of taskRows) {
    const cid = row.candidate_id;
    if (!byCandidate.has(cid)) byCandidate.set(cid, {});
    const attachments = Array.isArray(row.attachment) ? row.attachment : [];
    if (attachments.length) byCandidate.get(cid)[row.task_id] = attachments;
  }

  const candidateIds = [...byCandidate.keys()];

  // 2. Fetch existing form 298 records
  const formRecords = await CandidateCustomFormConfig.findAll({
    where: { candidate_id: { [Op.in]: candidateIds }, form_id: 298 },
    attributes: ["id", "candidate_id", "data"],
    raw: true,
  });
  const formMap = new Map(formRecords.map((r) => [r.candidate_id, r]));

  const updated = [],
    inserted = [],
    skipped = [];
  const BATCH_SIZE = 500;
  const toUpdate = [],
    toInsert = [];

  for (const [candidateId, taskMap] of byCandidate) {
    const formRecord = formMap.get(candidateId);
    const dataArr = formRecord
      ? [...(Array.isArray(formRecord.data) ? formRecord.data : [])]
      : [];
    const dataByKey = new Map(dataArr.map((f) => [f.uniqueName, f]));
    let changed = false;

    for (const [taskId, attachments] of Object.entries(taskMap)) {
      const uniqueName = TASK_TO_UNIQUE_NAME[taskId];
      if (!uniqueName) continue;

      const existing = dataByKey.get(uniqueName);
      // Skip if already has value
      if (existing && existing.value !== null && existing.value !== undefined) {
        skipped.push({
          candidate_id: candidateId,
          task_id: taskId,
          uniqueName,
          reason: "Already has value",
        });
        continue;
      }

      if (existing) {
        existing.value = attachments;
      } else {
        dataArr.push({
          type: "attachment",
          label: UNIQUE_NAME_TO_LABEL[uniqueName] || uniqueName,
          value: attachments,
          uniqueName,
        });
      }
      changed = true;
    }

    if (!changed) continue;

    if (formRecord) {
      toUpdate.push({
        id: formRecord.id,
        data: dataArr,
        candidate_id: candidateId,
      });
    } else {
      // No form 298 record — insert new one
      toInsert.push({
        candidate_id: candidateId,
        form_id: 298,
        data: dataArr,
        form_snapshot: FORM_298_SNAPSHOT,
      });
    }
  }

  // Batch updates
  for (let i = 0; i < toUpdate.length; i += BATCH_SIZE) {
    const batch = toUpdate.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map((r) =>
        CandidateCustomFormConfig.update(
          { data: r.data },
          { where: { id: r.id } },
        ),
      ),
    );
    updated.push(...batch.map((r) => r.candidate_id));
  }

  // Batch inserts
  for (let i = 0; i < toInsert.length; i += BATCH_SIZE) {
    const batch = toInsert.slice(i, i + BATCH_SIZE);
    await CandidateCustomFormConfig.bulkCreate(batch);
    inserted.push(...batch.map((r) => r.candidate_id));
  }

  console.log(
    `[migrate-task-attachments] updated:${updated.length} inserted:${inserted.length} skipped:${skipped.length}`,
  );

  res.json({
    message: "Migration complete",
    summary: {
      task_rows_read: taskRows.length,
      candidates_processed: byCandidate.size,
      updated: updated.length,
      inserted: inserted.length,
      skipped: skipped.length,
    },
    skipped,
  });
});

// POST /cleanup-ecard-duplicates
// Removes duplicate file_name entries from ecard_document for Oriental Insurance records
app.post("/cleanup-ecard-duplicates", async (req, res) => {
  const records = await EmployeeInsuranceDetails.findAll({
    where: {
      insurer_name: "The Oriental Insurance Co. Ltd.",
      active: true,
    },
    attributes: ["id", "employee_id", "ecard_document"],
    raw: true,
  });

  const updated = [], skipped = [];

  for (const record of records) {
    const existing = Array.isArray(record.ecard_document) ? record.ecard_document : [];
    if (existing.length === 0) continue;

    const seen = new Set();
    const deduped = [];
    for (const doc of existing) {
      if (!seen.has(doc.file_name)) {
        seen.add(doc.file_name);
        deduped.push(doc);
      }
    }

    if (deduped.length === existing.length) {
      skipped.push({ employee_id: record.employee_id, reason: "No duplicates found" });
      continue;
    }

    await EmployeeInsuranceDetails.update(
      { ecard_document: deduped },
      { where: { id: record.id } },
    );
    updated.push({
      employee_id: record.employee_id,
      before: existing.length,
      after: deduped.length,
      removed: existing.length - deduped.length,
    });
  }

  res.json({
    message: "Ecard duplicate cleanup complete",
    summary: { total_checked: records.length, updated: updated.length, skipped: skipped.length },
    updated,
  });
});

// POST /upload-ecard-zip
// ZIP where each file is named {employee_code}_{anything}.pdf
// Uploads file to S3, appends to ecard_document on employee_insurance_details
// POST /upload-ecard-zip-reliance
// Same ZIP logic but targets existing Reliance Insurance records only (update ecard, no insert)

app.post("/upload-ecard-zip", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });

  const zip = await JSZip.loadAsync(req.file.buffer);
  const fileEntries = Object.values(zip.files).filter((f) => !f.dir);

  // Extract all unique employee codes from filenames
  const empCodeSet = new Set(
    fileEntries.map((f) => f.name.split("/").pop().split("_")[0].trim()),
  );
  const empCodes = [...empCodeSet];

  // Lookup employees — corp 3, legal entity 1001
  const employees = await Employee.findAll({
    where: {
      employee_code: { [Op.in]: empCodes },
      corporation_id: 1,
      legal_entity_id: 189,
      client_corp_id: 1460,
      client_le_id: 1596,
    },
    attributes: [
      "employee_code",
      "employee_id",
      "legal_entity_id",
      "client_le_id",
      "client_sube_id",
      "sub_entity_id",
    ],
    raw: true,
  });
  const empMap = new Map(employees.map((e) => [e.employee_code, e]));

  // Fetch existing insurance records for these employees
  const employeeIds = employees.map((e) => e.employee_id);
  const insuranceRecords = await EmployeeInsuranceDetails.findAll({
    where: {
      employee_id: { [Op.in]: employeeIds },
      insurer_name: "The Oriental Insurance Co. Ltd.",
      active: true,
    },
    attributes: ["id", "employee_id", "ecard_document"],
    raw: true,
  });
  const insuranceMap = new Map(insuranceRecords.map((r) => [r.employee_id, r]));

  const updated = [],
    inserted = [],
    notFound = [];

  for (const entry of fileEntries) {
    const base = entry.name.split("/").pop();
    const nameParts = base.replace(/\.pdf$/i, "").split("_");
    const empCode = nameParts[0].trim();
    //const insuranceNo = nameParts.slice(2).join("_") || null;
    const emp = empMap.get(empCode);

    if (!emp) {
      notFound.push({
        file: base,
        reason: "Employee not found (corp 1460, legal entity 1596)",
      });
      continue;
    }

    // Upload file to S3
    const fileBuffer = Buffer.from(await entry.async("arraybuffer"));
    const fileId = uuidv4();
    const ext = base.split(".").pop().toLowerCase();
    const s3Key = `Employee_Document/Professional_Documents/Insurance_Documents/Ecards/${fileId}.${ext}`;
    const contentType = ext === "pdf" ? "application/pdf" : "image/jpeg";
    await uploadToS3(fileBuffer, s3Key, contentType);
    const fileUrl = `https://s3.ap-south-1.amazonaws.com/${process.env.S3_BUCKET}/${s3Key}`;

    const fileObj = {
      file_id: fileId,
      file_url: fileUrl,
      file_name: base,
      file_path: s3Key,
      file_size: fileBuffer.length / 1024,
      file_type: contentType,
      file_size_in_bytes: fileBuffer.length,
    };

    const insuranceRecord = insuranceMap.get(emp.employee_id);

    const newRecord = {
      employee_id: emp.employee_id,
      legal_entity_id: emp.client_le_id,
      sub_entity_id: emp.client_sube_id,
      insurance_no: null,
      ecard_document: [fileObj],
      validity_from: "2026-11-19",
      validity_to: "2027-11-18",
      insurer_name: "The Oriental Insurance Co. Ltd.",
      active: true,
    };

    if (insuranceRecord) {
      const existing = Array.isArray(insuranceRecord.ecard_document)
        ? insuranceRecord.ecard_document
        : [];
      const newDocs = [fileObj, ...existing];
      await EmployeeInsuranceDetails.update(
        { ecard_document: newDocs },
        { where: { id: insuranceRecord.id } },
      );
      updated.push({
        file: base,
        employee_code: empCode,
        employee_id: emp.employee_id,
      });
    } else {
      await EmployeeInsuranceDetails.create(newRecord);
      inserted.push({
        file: base,
        employee_code: empCode,
        employee_id: emp.employee_id,
      });
    }
  }

  res.json({
    message: "Upload complete",
    summary: {
      total_files: fileEntries.length,
      updated: updated.length,
      inserted: inserted.length,
      not_found: notFound.length,
    },
    not_found: notFound,
  });
});

app.listen(3020, async () => {
  try {
    await sequelize.authenticate();
    console.log("Connected to Database");
  } catch (err) {
    console.error("DB Connection failed:", err);
  }
  console.log("Server running on port 3020");
});
