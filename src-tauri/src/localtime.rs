//! Between UTC and this computer's local time (zip files keep local times). Seconds since 1970.

/// How far local time is ahead of UTC at a moment.
#[cfg(unix)]
fn offset(utc: i64) -> i64 {
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let t = utc as libc::time_t;
    if unsafe { libc::localtime_r(&t, &mut tm) }.is_null() {
        return 0;
    }
    tm.tm_gmtoff as i64
}

#[cfg(windows)]
fn offset(utc: i64) -> i64 {
    use windows_sys::Win32::{Foundation::SYSTEMTIME, System::Time::SystemTimeToTzSpecificLocalTime};
    let (y, m, d, h, mi, s) = civil(utc);
    let from = SYSTEMTIME { wYear: y as u16, wMonth: m as u16, wDayOfWeek: 0, wDay: d as u16, wHour: h as u16, wMinute: mi as u16, wSecond: s as u16, wMilliseconds: 0 };
    let mut to: SYSTEMTIME = unsafe { std::mem::zeroed() };
    if unsafe { SystemTimeToTzSpecificLocalTime(std::ptr::null(), &from, &mut to) } == 0 {
        return 0;
    }
    seconds(to.wYear as i64, to.wMonth as i64, to.wDay as i64, to.wHour as i64, to.wMinute as i64, to.wSecond as i64) - utc
}

pub fn to_local(utc: i64) -> i64 {
    utc + offset(utc)
}

pub fn from_local(local: i64) -> i64 {
    let near = local - offset(local);
    local - offset(near)
}

pub fn seconds(y: i64, m: i64, d: i64, h: i64, mi: i64, s: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    (era * 146_097 + doe - 719_468) * 86_400 + h * 3600 + mi * 60 + s
}

/// Year, month, day, hour, minute, second.
pub fn civil(secs: i64) -> (i64, i64, i64, i64, i64, i64) {
    let (days, rest) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, doy - (153 * mp + 2) / 5 + 1, rest / 3600, rest / 60 % 60, rest % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn there_and_back() {
        for t in [0, 951_782_400, 1_709_210_096, 1_798_761_599, 4_102_444_800] {
            let (y, m, d, h, mi, s) = civil(t);
            assert_eq!(seconds(y, m, d, h, mi, s), t);
            assert_eq!(from_local(to_local(t)), t);
        }
        assert_eq!(civil(1_709_210_096), (2024, 2, 29, 12, 34, 56));
    }
}
