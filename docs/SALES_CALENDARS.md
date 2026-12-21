# Regional sales calendars and outreach

## Configure the pilot

Sales Ops should confirm the response target, local workweek, hours and holidays before measuring performance. In the deployment dotenv, use workspace IDs as keys. This example gives one workspace a Sunday to Thursday schedule in Riyadh with a single illustrative closure.

```dotenv
CRM_FIRST_TOUCH_MINUTES=30
CRM_SALES_CALENDARS='{"workspace-id":{"timeZone":"Asia/Riyadh","workingDays":[0,1,2,3,4],"openHour":9,"closeHour":17,"holidays":["2027-01-03"]}}'
```

Compose passes the same calendar setting to CRM and Reporting. Recreate both services together after editing it. Use an IANA time zone, weekdays from 0 for Sunday through 6 for Saturday, and one daily shift starting at an inclusive whole hour and ending at an exclusive whole hour through 24. Supply holidays as local calendar dates. Keep shift boundaries outside ambiguous daylight-saving transition hours. A missing workspace entry preserves 24-hour elapsed lead deadlines and Monday to Friday UTC pacing. An invalid configured entry raises an error. An unset or invalid target disables new deadlines. Valid targets are whole minutes from 1 through 525600.

## Verify the results

1. In this example, create a lead on Thursday at 16:45 Riyadh time. A 30-minute target falls at 09:15 on the next working date, skipping holidays. Confirm the stored deadline survives reassignment. Existing deadlines remain intact.
2. In Leads, choose **Show first-touch SLA**. The report covers all accessible leads matching the current search and filters across pages. The rate divides on-time leads by the sum of on-time, late and currently overdue untouched leads. The panel lists pending deadlines, unknown timing, missing deadlines and closed untouched leads separately.
3. Log a completed call with a voicemail outcome. Verify outreach without a response. Then log a connected call. The original first-touch time remains unchanged and the lead now shows a recorded connection. A completed call counts as a connection only with the recorded CONNECTED outcome. Completed outreach with REPLIED or CUSTOMER_RESPONDED also counts. The default call outcome is UNCONFIRMED. These are recorded outcomes, not provider-verified replies. Prior records with a historical default of CONNECTED cannot be distinguished from explicit selections. Review those before evaluating historical performance. Response indicators require activity read permission.
4. In Sales reports verify elapsed working dates against the source cutoff in workspace local time. Pace includes the current working date and omits configured holidays. The underlying revenue period stays unchanged. Replaying a historical report uses the current calendar, so preserve the calendar configuration alongside any exported snapshot.
