import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Alert,
  TextInput,
  Modal,
  KeyboardAvoidingView,
  Platform,
  FlatList,
  Switch,
  Image,
  Dimensions,
  ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  runOnJS,
} from 'react-native-reanimated';
import { useTheme } from '../src/theme';
import { supabase } from '../src/services/supabase';
import { confirmRosterPhotoTransmission } from '../src/services/rosterPhotoConsent';
import { readRosterImageBase64 } from '../src/services/rosterImageData';
import { Card, Button, Input, TimePickerInput } from '../src/components/ui';
import { useAuthStore } from '../src/stores/authStore';
import { ImportProblemReportModal } from '../src/components/ImportProblemReportModal';
import { useShiftCodeStore } from '../src/stores/shiftCodeStore';
import { useShiftStore } from '../src/stores/shiftStore';
import { useScheduleStore } from '../src/stores/scheduleStore';
import { useCalendarStore } from '../src/stores/calendarStore';
import { usePersonStore } from '../src/stores/personStore';
import { loadGroupMembers, useGroupStore, type GroupMemberItem } from '../src/stores/groupStore';
import { COMMON_SHIFT_CODES, PERSON_COLOR_HEX } from '@shiftsnap/shared';
import type { OCRResult, OCRShift } from '@shiftsnap/shared';
const MY_COLOR_KEY = 'shiftsnap_my_schedule_color';

const STEPS = [1, 2, 3, 4] as const;
// Raised ~20% (was 180) so more of the schedule above/below the selected
// row stays visible — the "可視距離上下邊界" the user asked to widen.
const IMAGE_STRIP_HEIGHT = 216;
const SCREEN_WIDTH = Dimensions.get('window').width;
// Date-cell horizontal pitch in the strip below the image: cell width (44)
// plus the row gap (6). Used to translate a date-strip scroll into the
// matching pixel shift on the reference photo.
const DATE_CELL_PITCH = 50;
// The name column on a paper schedule is roughly this many day-columns
// wide; used to estimate the photo's per-day pixel width for scroll sync.
const NAME_COL_EQUIV = 3;
type GuideContrastMode = "low" | "normal" | "high";

function getMonthDateRange(yearMonth: string): { startDate: string; endDate: string } {
  const [year, month] = yearMonth.split('-').map(Number);
  const lastDay = new Date(year, month, 0).getDate();
  return {
    startDate: `${yearMonth}-01`,
    endDate: `${yearMonth}-${String(lastDay).padStart(2, '0')}`,
  };
}

function getWeekdayLabel(year: number, month: number, day: number, language: string): string {
  const weekday = new Date(year, month - 1, day).getDay();
  const zhLabels = ['日', '一', '二', '三', '四', '五', '六'];
  const enLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return language.startsWith('zh') ? zhLabels[weekday] : enLabels[weekday];
}

export default function ReviewScheduleScreen() {
  const theme = useTheme();
  const { t, i18n } = useTranslation();
  const params = useLocalSearchParams<{
    ocrResult: string;
    scheduleId: string;
    yearMonth: string;
    imageUrl: string;
  }>();
  const { user, isGuest, isOfflineReadOnly } = useAuthStore();
  const { shiftCodes, fetchShiftCodes, saveShiftCode } = useShiftCodeStore();
  const { createShiftsFromOCR } = useShiftStore();
  const { updateScheduleStatus, updateScheduleYearMonth } = useScheduleStore();
  const { isConnected, syncUserShifts } = useCalendarStore();
  const { persons, createPerson, resolveRosterPerson, fetchPersons } = usePersonStore();
  const { groups } = useGroupStore();
  const [scheduleMembers, setScheduleMembers] = useState<GroupMemberItem[]>([]);
  const storedSchedule = useScheduleStore((state) => state.schedules.find((item) => item.id === params.scheduleId));
  const [loadedScope, setLoadedScope] = useState<{ scheduleId: string; groupId: string | null } | null>(null);
  const [groupScopeRetry, setGroupScopeRetry] = useState(0);
  const scheduleGroupId = storedSchedule ? storedSchedule.group_id
    : loadedScope?.scheduleId === params.scheduleId ? loadedScope.groupId : undefined;
  const scheduleGroup = groups.find((group) => group.id === scheduleGroupId);
  const members = scheduleMembers.filter((member) => member.group_id === scheduleGroupId);
  const visibilityNotice = scheduleGroupId
    ? t('scan.groupVisibility', { group: scheduleGroup?.name || t('scan.scheduleGroup') })
    : t('scan.personalVisibility');

  // Wizard state
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [showReportProblem, setShowReportProblem] = useState(false);

  // Data state
  const [ocrData, setOcrData] = useState<OCRResult | null>(null);
  const [editMonth, setEditMonth] = useState<number | null>(null);
  const [editYear, setEditYear] = useState<number | null>(null);

  // Step 1: Selected person
  const [selectedPersonIndex, setSelectedPersonIndex] = useState<number | null>(null);

  // Step 2 & 3: Code confirmation
  const [sessionConfirmedCodes, setSessionConfirmedCodes] = useState<Set<string>>(new Set());
  const [sessionIgnoredCodes, setSessionIgnoredCodes] = useState<Set<string>>(new Set());
  const [expandedCode, setExpandedCode] = useState<string | null>(null);
  const [defMeaning, setDefMeaning] = useState('');
  const [defStartTime, setDefStartTime] = useState('');
  const [defEndTime, setDefEndTime] = useState('');
  const [defIsDayOff, setDefIsDayOff] = useState(false);

  // Cell editing modal (Step 2)
  const [editingCell, setEditingCell] = useState<{ date: number; code: string } | null>(null);
  const [editCode, setEditCode] = useState('');
  const [showOtherCodeInput, setShowOtherCodeInput] = useState(false);

  // Step 3: Coworker selection
  const [selectedCoworkers, setSelectedCoworkers] = useState<Map<number, boolean>>(new Map());
  const [coworkerColors, setCoworkerColors] = useState<Map<number, string>>(new Map());
  const [selfColor, setSelfColor] = useState('#4F6BFF');
  const [showColorPickerForRow, setShowColorPickerForRow] = useState<number | null>(null);

  // Step 4: Optional per-row "this row is group member X" tag. When set,
  // the row's shifts are written with that member's user_id and source
  // self_scan. This supplies the default personal schedule for a group
  // member who has no explicit claims. null leaves the row uploader-owned
  // as a reference_scan.
  const [coworkerAssignedUser, setCoworkerAssignedUser] = useState<Map<number, string>>(new Map());
  const [memberPickerForRow, setMemberPickerForRow] = useState<number | null>(null);
  const [selfAssignedUser, setSelfAssignedUser] = useState<string | null>(null);
  const [showSelfPicker, setShowSelfPicker] = useState(false);

  // Step 1: Re-analyze
  const [reanalyzing, setReanalyzing] = useState(false);
  const reanalyzeConsentPending = useRef(false);
  const [guideContrastMode, setGuideContrastMode] = useState<GuideContrastMode>("normal");

  // Step 4: Saving
  const [saving, setSaving] = useState(false);

  // Image reference strip
  const [imageDims, setImageDims] = useState<{ width: number; height: number } | null>(null);
  const [imageLoadFailed, setImageLoadFailed] = useState(false);

  // Gesture-based image strip transform
  const stripContainerWidth = SCREEN_WIDTH - 32; // minus padding
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const scale = useSharedValue(1);
  const savedTranslateX = useSharedValue(0);
  const savedTranslateY = useSharedValue(0);
  const savedScale = useSharedValue(1);
  const rowGuideCenterY = useSharedValue(IMAGE_STRIP_HEIGHT / 2);
  const savedRowGuideCenterY = useSharedValue(IMAGE_STRIP_HEIGHT / 2);

  const scheduleId = params.scheduleId;

  // Compute yearMonth from edited values
  const yearMonth = useMemo(() => {
    if (editYear && editMonth) {
      return `${editYear}-${String(editMonth).padStart(2, '0')}`;
    }
    return params.yearMonth;
  }, [editYear, editMonth, params.yearMonth]);

  // Parse OCR result
  useEffect(() => {
    if (params.ocrResult) {
      try {
        const data: OCRResult = JSON.parse(params.ocrResult);
        setOcrData(data);
        // Prefer params.yearMonth (reflects prior user edits) over OCR-detected values
        if (params.yearMonth) {
          const [y, m] = params.yearMonth.split('-').map(Number);
          if (y && m) {
            setEditYear(y);
            setEditMonth(m);
          } else {
            setEditMonth(data.detected_month);
            setEditYear(data.detected_year);
          }
        } else {
          setEditMonth(data.detected_month);
          setEditYear(data.detected_year);
        }
      } catch {
        Alert.alert(t('common.error'), t('review.parseError'));
        router.back();
      }
    }
  }, [params.ocrResult]);

  // Load shift codes
  useEffect(() => {
    if (user?.id) {
      fetchShiftCodes(user.id);
    }
  }, [user?.id]);

  // History routes may arrive without a cached schedule. Resolve its actual
  // group instead of borrowing whichever group is currently active.
  useEffect(() => {
    if (storedSchedule) return;
    let cancelled = false;
    setLoadedScope(null);
    Promise.resolve(supabase.from('schedules').select('group_id').eq('id', params.scheduleId).single())
      .then(({ data, error }) => {
        if (!cancelled && !error && data) setLoadedScope({ scheduleId: params.scheduleId, groupId: data.group_id });
      }).catch(() => { /* The action offers an explicit retry below. */ });
    return () => { cancelled = true; };
  }, [params.scheduleId, storedSchedule?.id, groupScopeRetry]);

  // Pull group members so the "tag this row as ..." picker lists them.
  // Keep the picker tied to this schedule even if the active group changes.
  useEffect(() => {
    let cancelled = false;
    setScheduleMembers([]);
    if (scheduleGroupId && !isGuest) {
      loadGroupMembers(scheduleGroupId)
        .then((loaded) => { if (!cancelled) setScheduleMembers(loaded); })
        .catch((error) => console.warn('Failed to load roster group members:', error));
    }
    return () => { cancelled = true; };
  }, [scheduleGroupId, isGuest]);

  // Load saved self color
  useEffect(() => {
    AsyncStorage.getItem(MY_COLOR_KEY).then((color) => {
      if (color) setSelfColor(color);
    });
  }, []);

  // Get original image dimensions for reference strip
  useEffect(() => {
    setImageLoadFailed(false);
    if (params.imageUrl) {
      Image.getSize(
        params.imageUrl,
        (width, height) => setImageDims({ width, height }),
        () => {
          console.warn('Failed to get image dimensions for:', params.imageUrl?.slice(0, 80));
          // Fallback: use typical phone photo aspect ratio so image strip still shows
          setImageDims({ width: 4032, height: 3024 });
        }
      );
    }
  }, [params.imageUrl]);

  // Base image dimensions (fit width to container)
  const imageBaseWidth = stripContainerWidth;
  const imageBaseHeight = imageDims
    ? imageDims.height * (stripContainerWidth / imageDims.width)
    : 0;

  // Height of the horizontal "your row" guide band — approximate one
  // schedule row so the user can drop their name-row cleanly inside it.
  const rowGuideHeight = useMemo(() => {
    if (!imageDims || !ocrData) return 44;
    const rh = imageBaseHeight / (ocrData.rows.length + 1);
    return Math.max(28, Math.min(rh, 80));
  }, [imageDims, ocrData, imageBaseHeight]);

  // Calculate initial transform for image strip
  const getInitialTransform = useCallback(() => {
    if (!imageDims || !ocrData || selectedPersonIndex === null) return null;
    const rowCount = ocrData.rows.length + 1; // +1 for header row
    const rowHeight = imageBaseHeight / rowCount;
    // Center the selected person's row vertically in the strip
    const selectedRowCenter = (selectedPersonIndex + 1 + 0.5) * rowHeight;
    const yOffset = -(selectedRowCenter - IMAGE_STRIP_HEIGHT / 2);
    return { scale: 1, translateX: 0, translateY: yOffset };
  }, [imageDims, ocrData, selectedPersonIndex, imageBaseHeight]);

  const resetTransform = useCallback(() => {
    const initial = getInitialTransform();
    if (!initial) return;
    translateX.value = withTiming(initial.translateX, { duration: 300 });
    translateY.value = withTiming(initial.translateY, { duration: 300 });
    scale.value = withTiming(initial.scale, { duration: 300 });
    rowGuideCenterY.value = withTiming(IMAGE_STRIP_HEIGHT / 2, { duration: 300 });
    savedTranslateX.value = initial.translateX;
    savedTranslateY.value = initial.translateY;
    savedScale.value = initial.scale;
    savedRowGuideCenterY.value = IMAGE_STRIP_HEIGHT / 2;
  }, [getInitialTransform]);

  // Set initial transform when image dims / selected person change
  useEffect(() => {
    const initial = getInitialTransform();
    if (!initial) return;
    translateX.value = initial.translateX;
    translateY.value = initial.translateY;
    scale.value = initial.scale;
    savedTranslateX.value = initial.translateX;
    savedTranslateY.value = initial.translateY;
    savedScale.value = initial.scale;
    rowGuideCenterY.value = IMAGE_STRIP_HEIGHT / 2;
    savedRowGuideCenterY.value = IMAGE_STRIP_HEIGHT / 2;
  }, [imageDims, selectedPersonIndex, ocrData]);

  // Gesture definitions for image strip
  const panGesture = Gesture.Pan()
    .minPointers(2)
    .onUpdate((e) => {
      translateX.value = savedTranslateX.value + e.translationX;
      translateY.value = savedTranslateY.value + e.translationY;
    })
    .onEnd(() => {
      savedTranslateX.value = translateX.value;
      savedTranslateY.value = translateY.value;
    });

  const pinchGesture = Gesture.Pinch()
    .onUpdate((e) => {
      const newScale = savedScale.value * e.scale;
      scale.value = Math.min(Math.max(newScale, 0.5), 5);
    })
    .onEnd(() => {
      savedScale.value = scale.value;
    });

  const doubleTapGesture = Gesture.Tap()
    .numberOfTaps(2)
    .onStart(() => {
      runOnJS(resetTransform)();
    });

  const composedGesture = Gesture.Race(
    doubleTapGesture,
    Gesture.Simultaneous(panGesture, pinchGesture)
  );

  const rowGuidePanGesture = Gesture.Pan()
    .onUpdate((e) => {
      const minY = rowGuideHeight / 2;
      const maxY = IMAGE_STRIP_HEIGHT - rowGuideHeight / 2;
      const next = savedRowGuideCenterY.value + e.translationY;
      rowGuideCenterY.value = Math.min(Math.max(next, minY), maxY);
    })
    .onEnd(() => {
      savedRowGuideCenterY.value = rowGuideCenterY.value;
    });

  const rowGuideDoubleTapGesture = Gesture.Tap()
    .numberOfTaps(2)
    .onStart(() => {
      rowGuideCenterY.value = withTiming(IMAGE_STRIP_HEIGHT / 2, { duration: 200 });
      savedRowGuideCenterY.value = IMAGE_STRIP_HEIGHT / 2;
    });

  const rowGuideGesture = Gesture.Race(rowGuideDoubleTapGesture, rowGuidePanGesture);

  const animatedImageStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value },
      { scale: scale.value },
    ],
  }));

  const animatedRowGuideStyle = useAnimatedStyle(() => ({
    top: rowGuideCenterY.value - rowGuideHeight / 2,
  }));

  // Keep the reference image following the date-cell strip. Without this,
  // scrolling the date list right to compare later days leaves the image
  // showing whatever columns were visible before — the exact "can't line
  // them up after moving right" complaint. The user still pinch/pans to
  // align the image by eye once; from then on horizontal date-strip
  // scrolling shifts the image to preserve it.
  //
  // The previous version shifted the image 1:1 with the scroll offset, but a
  // date cell (~50px) is far wider than one day-column in the photo, so the
  // image raced ahead and never stayed aligned. We now scale the shift by
  // the photo's estimated per-day width (accounting for the current zoom),
  // so one day of scrolling moves the image by one day-column.
  const lastDateScrollX = useRef(0);
  const handleDateStripScroll = useCallback((e: any) => {
    const x = e.nativeEvent.contentOffset.x;
    const delta = x - lastDateScrollX.current;
    lastDateScrollX.current = x;
    if (!imageDims) return;
    const [yy, mm] = (yearMonth || '').split('-').map(Number);
    const dim = yy && mm ? new Date(yy, mm, 0).getDate() : 31;
    const imageDayPitch = (imageBaseWidth / (dim + NAME_COL_EQUIV)) * scale.value;
    const factor = imageDayPitch / DATE_CELL_PITCH;
    translateX.value -= delta * factor;
    savedTranslateX.value = translateX.value;
  }, [imageDims, imageBaseWidth, yearMonth]);

  // Initialize coworker selections when OCR data and selected person are set
  useEffect(() => {
    if (!ocrData || selectedPersonIndex === null) return;
    const newSelected = new Map<number, boolean>();
    const newColors = new Map<number, string>();
    let colorIdx = 0;
    ocrData.rows.forEach((_, idx) => {
      if (idx === selectedPersonIndex) return;
      newSelected.set(idx, true);
      newColors.set(idx, PERSON_COLOR_HEX[colorIdx % PERSON_COLOR_HEX.length]);
      colorIdx++;
    });
    setSelectedCoworkers(newSelected);
    setCoworkerColors(newColors);
  }, [ocrData, selectedPersonIndex]);

  // Collect all person names from OCR rows
  const personNames = useMemo(() => {
    if (!ocrData) return new Set<string>();
    const names = new Set<string>();
    ocrData.rows.forEach((row) => {
      if (row.name) names.add(row.name);
    });
    return names;
  }, [ocrData]);

  // Determine if a code is likely a person name, date number, or weekday (not a shift code)
  const isAutoIgnorable = useCallback((code: string): boolean => {
    if (personNames.has(code)) return true;
    const num = parseInt(code, 10);
    if (!isNaN(num) && num >= 1 && num <= 31 && String(num) === code) return true;
    const weekdays = new Set(['日','一','二','三','四','五','六','Mon','Tue','Wed','Thu','Fri','Sat','Sun']);
    if (weekdays.has(code)) return true;
    return false;
  }, [personNames]);

  // Auto-ignore person names, dates, and weekday tokens when entering Step 2
  useEffect(() => {
    if (!ocrData || selectedPersonIndex === null) return;
    const autoIgnored = new Set<string>();
    ocrData.rows.forEach((row) => {
      row.shifts.forEach((s) => {
        if (isAutoIgnorable(s.code)) autoIgnored.add(s.code);
      });
    });
    setSessionIgnoredCodes(autoIgnored);
  }, [ocrData, selectedPersonIndex, isAutoIgnorable]);

  // Is this the user's first time? (no confirmed codes in DB at all)
  const isFirstTime = useMemo(() => {
    return shiftCodes.filter((sc) => sc.is_confirmed).length === 0;
  }, [shiftCodes]);

  // Whether a code needs confirmation
  const codeNeedsConfirmation = useCallback(
    (code: string): boolean => {
      if (sessionConfirmedCodes.has(code)) return false;
      if (isFirstTime) return true;
      const existing = shiftCodes.find((sc) => sc.code === code);
      return !existing || !existing.is_confirmed;
    },
    [sessionConfirmedCodes, isFirstTime, shiftCodes]
  );

  // Get code status for display
  const getCodeStatus = useCallback(
    (code: string): 'confirmed' | 'suggested' | 'unknown' => {
      if (sessionConfirmedCodes.has(code)) return 'confirmed';
      const existing = shiftCodes.find((sc) => sc.code === code);
      if (existing?.is_confirmed) return 'confirmed';
      const common = COMMON_SHIFT_CODES.find((c) => c.code === code);
      if (common || existing) return 'suggested';
      return 'unknown';
    },
    [sessionConfirmedCodes, shiftCodes]
  );

  const getConfidenceColor = useCallback(
    (confidence: number) => {
      if (confidence >= 0.9) return theme.colors.success;
      if (confidence >= 0.7) return theme.colors.warning;
      return theme.colors.error;
    },
    [theme]
  );

  const guideContrastStyle = useMemo(() => {
    const base = theme.colors.primary;
    const highContrastLine = theme.isDark ? "#FFFFFF" : "#0F172A";
    return {
      bandColor: `${base}14`,
      lineColor: guideContrastMode === "high"
        ? highContrastLine
        : `${base}${guideContrastMode === "low" ? "33" : "AA"}`,
      markerColor: guideContrastMode === "high"
        ? (theme.isDark ? "rgba(255,255,255,0.82)" : "rgba(15,23,42,0.82)")
        : `${base}${guideContrastMode === "low" ? "33" : "AA"}`,
      tagBg: base,
      tagText: "#FFFFFF",
      handleBg: base,
    };
  }, [guideContrastMode, theme]);

  // Selected person's row
  const selectedRow = useMemo(() => {
    if (ocrData && selectedPersonIndex !== null) {
      return ocrData.rows[selectedPersonIndex] ?? null;
    }
    return null;
  }, [ocrData, selectedPersonIndex]);

  // Unique codes from selected person's row (Step 2)
  const myUniqueCodes = useMemo(() => {
    if (!selectedRow) return [];
    const codes = new Set<string>();
    selectedRow.shifts.forEach((s) => codes.add(s.code));
    return Array.from(codes);
  }, [selectedRow]);

  // Codes needing confirmation in Step 2
  const myCodesNeedingConfirmation = useMemo(() => {
    return myUniqueCodes.filter((code) => codeNeedsConfirmation(code));
  }, [myUniqueCodes, codeNeedsConfirmation]);

  // All codes from OTHER people's rows that weren't in my row (Step 3)
  const otherUniqueCodes = useMemo(() => {
    if (!ocrData || selectedPersonIndex === null) return [];
    const myCodes = new Set(myUniqueCodes);
    const otherCodes = new Set<string>();
    ocrData.rows.forEach((row, idx) => {
      if (idx === selectedPersonIndex) return;
      row.shifts.forEach((s) => {
        if (!myCodes.has(s.code)) otherCodes.add(s.code);
      });
    });
    return Array.from(otherCodes);
  }, [ocrData, selectedPersonIndex, myUniqueCodes]);

  // Other codes needing confirmation (Step 3)
  const otherCodesNeedingConfirmation = useMemo(() => {
    return otherUniqueCodes.filter((code) => codeNeedsConfirmation(code));
  }, [otherUniqueCodes, codeNeedsConfirmation]);

  // --- Step 1: Person selection ---
  const handleSelectPerson = (idx: number) => {
    setSelectedPersonIndex(idx);
    setStep(2);
  };

  // --- Step 2: Cell editing ---
  // Candidate codes for the picker: codes already seen on this person's row,
  // plus the user's own confirmed shift codes — covers both "codes OCR
  // found this month" and "codes the user has used before but this month
  // happens not to show". Sorted so the picker order is stable.
  const cellCodeCandidates = useMemo(() => {
    const codes = new Set<string>(myUniqueCodes);
    shiftCodes.forEach((sc) => codes.add(sc.code));
    return Array.from(codes).sort();
  }, [myUniqueCodes, shiftCodes]);

  const handleCellPress = (day: number, currentCode: string) => {
    setEditingCell({ date: day, code: currentCode });
    setEditCode(currentCode);
    // If the current code isn't a known candidate, open straight into
    // manual entry so an existing custom value isn't hidden behind "Other".
    setShowOtherCodeInput(!!currentCode && !cellCodeCandidates.includes(currentCode));
  };

  const handleCellSave = () => {
    if (!editingCell || !ocrData || selectedPersonIndex === null) return;
    const newCode = editCode.trim();
    if (!newCode) {
      setEditingCell(null);
      return;
    }

    const newRows = [...ocrData.rows];
    const row = { ...newRows[selectedPersonIndex] };
    const shifts = [...row.shifts];
    const idx = shifts.findIndex((s) => s.date === editingCell.date);
    if (idx >= 0) {
      shifts[idx] = { ...shifts[idx], code: newCode, confidence: 1.0 };
    } else {
      shifts.push({ date: editingCell.date, code: newCode, confidence: 1.0 });
    }
    row.shifts = shifts;
    newRows[selectedPersonIndex] = row;
    setOcrData({ ...ocrData, rows: newRows });
    setEditingCell(null);
  };

  const handleDeleteCell = () => {
    if (!editingCell || !ocrData || selectedPersonIndex === null) return;
    const newRows = [...ocrData.rows];
    const row = { ...newRows[selectedPersonIndex] };
    row.shifts = row.shifts.filter((s) => s.date !== editingCell.date);
    newRows[selectedPersonIndex] = row;
    setOcrData({ ...ocrData, rows: newRows });
    setEditingCell(null);
  };

  // --- Code confirmation (shared by Step 2 & 3) ---
  const [savingCode, setSavingCode] = useState(false);

  const handleExpandCode = (code: string) => {
    if (savingCode) return;
    // Always open as modal — pre-fill from existing DB entry, or from COMMON_SHIFT_CODES
    const existing = shiftCodes.find((sc) => sc.code === code);
    if (existing) {
      setDefMeaning(existing.meaning);
      setDefStartTime(existing.start_time || '');
      setDefEndTime(existing.end_time || '');
      setDefIsDayOff(existing.is_day_off);
    } else {
      const common = COMMON_SHIFT_CODES.find((c) => c.code === code);
      if (common) {
        setDefMeaning(t(common.meaningKey, { defaultValue: common.meaning }));
        setDefStartTime(common.start_time || '');
        setDefEndTime(common.end_time || '');
        setDefIsDayOff(common.is_day_off);
      } else {
        setDefMeaning('');
        setDefStartTime('');
        setDefEndTime('');
        setDefIsDayOff(false);
      }
    }
    setExpandedCode(code);
  };

  const handleConfirmCode = async (code: string) => {
    if (!user || savingCode) return;
    if (!defMeaning.trim()) {
      Alert.alert(t('common.error'), t('shifts.meaningRequired'));
      return;
    }

    setSavingCode(true);
    try {
      await saveShiftCode(
        user.id,
        code,
        defMeaning.trim(),
        defIsDayOff ? null : defStartTime || null,
        defIsDayOff ? null : defEndTime || null,
        defIsDayOff
      );

      setSessionConfirmedCodes((prev) => new Set(prev).add(code));
      setExpandedCode(null);
    } catch (e) {
      console.error('Failed to save shift code:', e);
      Alert.alert(t('common.error'), t('shifts.failedToSave'));
    } finally {
      setSavingCode(false);
    }
  };

  // Quick confirm as day off (bypass modal)
  const handleQuickDayOff = async (code: string) => {
    if (!user || savingCode) return;
    setSavingCode(true);
    try {
      await saveShiftCode(user.id, code, t('review.dayOff'), null, null, true);
      setSessionConfirmedCodes((prev) => new Set(prev).add(code));
    } catch (e) {
      console.error('Failed to save shift code:', e);
      Alert.alert(t('common.error'), t('shifts.failedToSave'));
    } finally {
      setSavingCode(false);
    }
  };

  const showGroupScopeUnavailable = () => {
    Alert.alert(
      t('common.error'),
      t('review.visibilityUnavailable'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('common.retry'), onPress: () => setGroupScopeRetry((attempt) => attempt + 1) },
      ],
    );
  };

  // Re-analyze the schedule image
  const handleReanalyze = async () => {
    if (isOfflineReadOnly) {
      Alert.alert(t('common.error'), t('offline.readOnly'));
      return;
    }
    if (!params.imageUrl || reanalyzing || reanalyzeConsentPending.current) return;
    reanalyzeConsentPending.current = true;
    try {
      if (scheduleGroupId === undefined) {
        showGroupScopeUnavailable();
        return;
      }
      if (!await confirmRosterPhotoTransmission('reanalyze', isGuest ? undefined : visibilityNotice)) return;
      if (useAuthStore.getState().isOfflineReadOnly || useAuthStore.getState().user?.id !== user?.id) {
        Alert.alert(t('common.error'), t('offline.readOnly'));
        return;
      }
      setReanalyzing(true);
      const base64 = await readRosterImageBase64(params.imageUrl);

      // Call OCR with hint to extract more rows
      const { data, error } = await supabase.functions.invoke('ocr-process', {
        body: {
          imageBase64: base64,
          imageMimeType: 'image/jpeg',
          recognitionMode: 'accurate',
          hint: 'Please extract ALL rows/people from the schedule. Include every person visible in the image, even if partially visible.',
        },
      });

      if (error || !data?.success) {
        throw new Error(data?.raw_response || error?.message || 'OCR failed');
      }

      // Update OCR data with new results
      const newOcrData: OCRResult = data;
      setOcrData(newOcrData);
      if (newOcrData.detected_year) setEditYear(newOcrData.detected_year);
      if (newOcrData.detected_month) setEditMonth(newOcrData.detected_month);
      // Reset person selection
      setSelectedPersonIndex(null);
      setSessionConfirmedCodes(new Set());
      setSessionIgnoredCodes(new Set());
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      Alert.alert(t('common.error'), msg);
    } finally {
      setReanalyzing(false);
      reanalyzeConsentPending.current = false;
    }
  };

  // --- Step navigation ---
  const hasCoworkers = ocrData ? ocrData.rows.length > 1 : false;

  const goToStep3 = () => {
    const allOtherHandledForSkip = otherUniqueCodes.every(
      (code) => !codeNeedsConfirmation(code) || sessionIgnoredCodes.has(code)
    );
    if (otherUniqueCodes.length === 0 || allOtherHandledForSkip) {
      // No other codes to confirm — skip to Step 4
      setStep(4);
    } else {
      setStep(3);
    }
  };

  // --- Step 4: Confirm & Save ---
  const handleConfirmAndSave = async () => {
    if (isOfflineReadOnly) {
      Alert.alert(t('common.error'), t('offline.readOnly'));
      return;
    }
    if (!user || !ocrData || !scheduleId || !yearMonth || selectedPersonIndex === null) return;
    if (scheduleGroupId === undefined) {
      showGroupScopeUnavailable();
      return;
    }

    setSaving(true);
    try {
      // Save self color
      await AsyncStorage.setItem(MY_COLOR_KEY, selfColor);

      // Each imported row retains its OCR label in name_on_schedule, while its
      // person_id resolves through the schedule group's canonical/alias rule.
      // Fuzzy mode intentionally resolves exact aliases only; it never merges.
      const personMap = new Map<number, string>();
      const resolveReviewPerson = async (rowIndex: number, name: string, color: string) => {
        if (scheduleGroupId) {
          const personId = await resolveRosterPerson(scheduleGroupId, name, color);
          personMap.set(rowIndex, personId);
          return;
        }
        const existingPerson = persons.find((person) => person.name === name && person.group_id === null);
        const personId = existingPerson?.id ?? await createPerson(user.id, name, undefined, color, null);
        personMap.set(rowIndex, personId);
      };

      const rowsToResolve = new Map<number, { name: string; color: string }>();
      for (const [rowIndex, isSelected] of selectedCoworkers.entries()) {
        if (!isSelected) continue;
        const row = ocrData.rows[rowIndex];
        rowsToResolve.set(rowIndex, {
          name: row?.name || `Person ${rowIndex + 1}`,
          color: coworkerColors.get(rowIndex) || PERSON_COLOR_HEX[0],
        });
      }

      // Resolve the selected row as well. This lets a later claim follow the
      // same person across months even when that row belongs to the uploader.
      const selectedRow = ocrData.rows[selectedPersonIndex];
      rowsToResolve.set(selectedPersonIndex, {
        name: selectedRow?.name || `Person ${selectedPersonIndex + 1}`,
        color: selfColor,
      });
      await Promise.all(
        Array.from(rowsToResolve.entries()).map(([rowIndex, row]) =>
          resolveReviewPerson(rowIndex, row.name, row.color),
        ),
      );

      const allCodes = useShiftCodeStore.getState().shiftCodes;
      const codeMap = [
        ...allCodes.map((sc) => ({
          code: sc.code,
          start_time: sc.start_time,
          end_time: sc.end_time,
          is_day_off: sc.is_day_off,
        })),
        ...COMMON_SHIFT_CODES.filter(
          (c) => !allCodes.find((sc) => sc.code === c.code)
        ).map((c) => ({
          code: c.code,
          start_time: c.start_time,
          end_time: c.end_time ?? null,
          is_day_off: c.is_day_off,
        })),
      ];

      // userMap: rowIndex → target user_id for any row the uploader has
      // tagged as "this is <group member>". Self row may also be tagged
      // (e.g. husband uploading wife's schedule and tagging the primary
      // row as wife). Untagged rows stay as the uploader / reference.
      const userMap = new Map<number, string>();
      coworkerAssignedUser.forEach((uid, rowIndex) => {
        if (uid && rowIndex !== selectedPersonIndex) userMap.set(rowIndex, uid);
      });
      if (selfAssignedUser && selfAssignedUser !== user.id) {
        userMap.set(selectedPersonIndex, selfAssignedUser);
      }

      await createShiftsFromOCR(scheduleId, user.id, ocrData, codeMap, yearMonth, selectedPersonIndex, personMap, userMap);
      // The core shift write is complete. Persist schedule metadata before
      // success; a legend refresh must not turn a completed save into a failure.
      let scheduleMetadataSaved = true;
      if (yearMonth !== params.yearMonth) {
        try {
          await updateScheduleYearMonth(scheduleId, yearMonth);
        } catch (error) {
          scheduleMetadataSaved = false;
          console.warn('Shift rows saved, but schedule month metadata was not updated:', error);
        }
      }
      try {
        await updateScheduleStatus(scheduleId, 'published');
      } catch (error) {
        scheduleMetadataSaved = false;
        console.warn('Shift rows saved, but schedule status was not updated:', error);
      }

      void fetchPersons(user.id).catch((error) => {
        console.warn('Person refresh failed:', error);
      });

      const { lastMonthRefreshStatus } = useShiftStore.getState();
      const phoneCopyReady = lastMonthRefreshStatus?.yearMonth === yearMonth
        && lastMonthRefreshStatus.refreshed && lastMonthRefreshStatus.persisted;
      const confirmation = [
        !scheduleMetadataSaved ? t('review.scheduleSavedMetadataPending') : null,
        !phoneCopyReady ? t('review.scheduleSavedPhoneCopyPending') : null,
      ].filter(Boolean).join('\n\n') || t('review.scheduleSavedDesc');
      Alert.alert(t('review.scheduleSaved'), confirmation, [
        ...(isConnected ? [{ text: t('settings.exportReview'), onPress: () => {
          void syncUserShifts(user.id, getMonthDateRange(yearMonth));
        } }] : []),
        { text: t('review.viewCalendar'), onPress: () => router.replace('/(tabs)/calendar') },
        { text: t('review.goHome'), onPress: () => router.replace('/(tabs)/home') },
      ]);
    } catch (err) {
      console.error('Save failed:', err);
      const detail = err instanceof Error ? err.message : String(err);
      Alert.alert(t('common.error'), `${t('review.saveFailed')}\n\n${detail}`);
    } finally {
      setSaving(false);
    }
  };

  // --- Summary computations for Step 4 ---
  const selectedCoworkerCount = useMemo(() => {
    let count = 0;
    for (const [, isSelected] of selectedCoworkers) {
      if (isSelected) count++;
    }
    return count;
  }, [selectedCoworkers]);

  const summary = useMemo(() => {
    if (!selectedRow || !ocrData) {
      return { personName: '', shiftCount: 0, codesConfirmed: 0, coworkerCount: 0 };
    }
    return {
      personName: selectedRow.name || '',
      shiftCount: selectedRow.shifts.length,
      codesConfirmed: sessionConfirmedCodes.size + shiftCodes.filter((sc) => sc.is_confirmed).length,
      coworkerCount: selectedCoworkerCount,
    };
  }, [selectedRow, ocrData, sessionConfirmedCodes, shiftCodes, selectedCoworkerCount]);

  // --- Loading state ---
  if (!ocrData || !yearMonth) {
    return (
      <SafeAreaView style={[styles.container, { backgroundColor: theme.colors.warmWhite }]}>
        <Text style={{ color: theme.colors.textMuted, textAlign: 'center', marginTop: 100 }}>
          Loading...
        </Text>
      </SafeAreaView>
    );
  }

  const [year, month] = yearMonth.split('-').map(Number);
  const monthName = new Date(year, month - 1).toLocaleDateString('en', { month: 'long', year: 'numeric' });
  const daysInMonth = new Date(year, month, 0).getDate();

  // =====================================================
  // Code confirmation list — used by Step 2 and Step 3
  // =====================================================
  const renderCodeList = (codes: string[]) => {
    return codes.map((code) => {
      const status = getCodeStatus(code);
      const needsConfirm = codeNeedsConfirmation(code);
      const isExpanded = expandedCode === code;
      const isIgnored = sessionIgnoredCodes.has(code);

      // Determine status color
      let statusColor = theme.colors.success;
      let statusLabel = t('review.confirmed');
      if (isIgnored) {
        statusColor = theme.colors.textMuted;
        statusLabel = t('review.ignored');
      } else if (needsConfirm) {
        if (status === 'suggested') {
          statusColor = theme.colors.warning;
          statusLabel = t('review.needsConfirm');
        } else {
          statusColor = theme.colors.error;
          statusLabel = t('review.needsDefinition');
        }
      }

      // Get current meaning for display
      const existing = shiftCodes.find((sc) => sc.code === code);
      const common = COMMON_SHIFT_CODES.find((c) => c.code === code);
      const displayMeaning = existing?.meaning || (common ? t(common.meaningKey, { defaultValue: common.meaning }) : '') || '';

      return (
        <View key={code} style={isIgnored ? { opacity: 0.5 } : undefined}>
          <TouchableOpacity
            style={[
              styles.codeRow,
              {
                backgroundColor: isIgnored
                  ? theme.colors.textMuted + '08'
                  : needsConfirm
                    ? (status === 'unknown' ? theme.colors.error + '08' : theme.colors.warning + '08')
                    : theme.colors.success + '08',
                borderColor: isIgnored
                  ? theme.colors.textMuted + '30'
                  : needsConfirm ? statusColor + '30' : theme.colors.success + '30',
              },
            ]}
            onPress={() => {
              if (savingCode) return;
              if (isIgnored) {
                setSessionIgnoredCodes((prev) => { const n = new Set(prev); n.delete(code); return n; });
              } else {
                handleExpandCode(code);
              }
            }}
          >
            <View style={[styles.codeBadge, { backgroundColor: statusColor + '18' }]}>
              <Text style={[styles.codeBadgeText, { color: statusColor }]}>{code}</Text>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={[styles.codeMeaning, { color: isIgnored ? theme.colors.textMuted : theme.colors.textPrimary }]}>
                {isIgnored ? t('review.tapToRestore') : (displayMeaning || '—')}
              </Text>
              <Text style={[styles.codeStatus, { color: statusColor }]}>{statusLabel}</Text>
            </View>
            {!isIgnored && needsConfirm && (
              <View style={styles.codeRowActions}>
                <TouchableOpacity
                  onPress={(e) => {
                    e.stopPropagation?.();
                    handleQuickDayOff(code);
                  }}
                  disabled={savingCode}
                  style={[styles.quickDayOffBtn, { backgroundColor: theme.colors.success + '18', borderColor: theme.colors.success + '40' }]}
                  hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
                >
                  <Ionicons name="checkmark" size={20} color={theme.colors.success} />
                  <Text style={[styles.quickDayOffLabel, { color: theme.colors.success }]}>
                    {t('review.dayOff')}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={(e) => {
                    e.stopPropagation?.();
                    setSessionIgnoredCodes((prev) => new Set(prev).add(code));
                  }}
                  style={[styles.codeRowIgnoreBtn, { borderColor: theme.colors.textMuted + '40' }]}
                  hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
                >
                  <Ionicons name="close" size={18} color={theme.colors.textMuted} />
                </TouchableOpacity>
              </View>
            )}
            {!needsConfirm && !isIgnored && (
              <Ionicons name="checkmark-circle" size={20} color={theme.colors.success} />
            )}
          </TouchableOpacity>
        </View>
      );
    });
  };

  // =====================================================
  // STEP 1: Select Person — "Who are you?"
  // =====================================================
  const renderStep1 = () => (
    <View style={{ flex: 1 }}>
      <View style={styles.stepContentHeader}>
        <Text style={[styles.stepTitle, { color: theme.colors.textPrimary }]}>
          {t('review.selectTitle')}
        </Text>
        <Text style={[styles.stepHint, { color: theme.colors.textSecondary }]}>
          {t('review.selectHint')}
        </Text>
      </View>

      <FlatList
        data={ocrData.rows}
        keyExtractor={(_, idx) => String(idx)}
        contentContainerStyle={{ padding: 16, gap: 10 }}
        renderItem={({ item: row, index: idx }) => (
          <Card
            onPress={() => handleSelectPerson(idx)}
            style={styles.personCard}
          >
            <View style={styles.personCardInner}>
              <View style={[styles.personAvatar, { backgroundColor: theme.colors.primary + '20' }]}>
                <Text style={[styles.personAvatarText, { color: theme.colors.primary }]}>
                  {(row.name || '?')[0]}
                </Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.personCardName, { color: theme.colors.textPrimary }]}>
                  {row.name || '?'}
                </Text>
                <Text style={[styles.personShiftCount, { color: theme.colors.textSecondary }]}>
                  {t('review.shiftsCount', { count: row.shifts.length })}
                </Text>
              </View>
              <View style={[styles.selectMeChip, { backgroundColor: theme.colors.primary + '10', borderColor: theme.colors.primary + '30' }]}>
                <Text style={[styles.selectMeText, { color: theme.colors.primary }]}>
                  {t('review.iAmThis')}
                </Text>
                <Ionicons name="arrow-forward" size={14} color={theme.colors.primary} />
              </View>
            </View>
          </Card>
        )}
        ListFooterComponent={
          <View style={styles.reanalyzeSection}>
            <Text style={[styles.reanalyzeHint, { color: theme.colors.textMuted }]}>
              {t('review.reanalyzeHint')}
            </Text>
            <TouchableOpacity
              style={[styles.reanalyzeBtn, {
                backgroundColor: theme.colors.warning + '12',
                borderColor: theme.colors.warning + '50',
              }]}
              onPress={handleReanalyze}
              disabled={reanalyzing}
            >
              {reanalyzing ? (
                <ActivityIndicator size="small" color={theme.colors.warning} />
              ) : (
                <Ionicons name="refresh" size={22} color={theme.colors.warning} />
              )}
              <Text style={[styles.reanalyzeBtnText, { color: theme.colors.warning }]}>
                {reanalyzing ? t('review.reanalyzing') : t('review.reanalyze')}
              </Text>
            </TouchableOpacity>
          </View>
        }
      />
    </View>
  );

  // =====================================================
  // STEP 2: My Schedule + Code Confirmation
  // =====================================================
  const renderStep2 = () => {
    if (!selectedRow) return null;

    const shiftMap = new Map<number, OCRShift>();
    selectedRow.shifts.forEach((s) => shiftMap.set(s.date, s));

    const allMyCodesHandled = myUniqueCodes.every(
      (code) => !codeNeedsConfirmation(code) || sessionIgnoredCodes.has(code)
    );

    return (
      <View style={{ flex: 1 }}>
        {/* Month/Year editable row */}
        <View style={[styles.monthYearRow, { backgroundColor: theme.colors.cardBackground, borderColor: theme.colors.border }]}>
          <View style={styles.monthYearField}>
            <Text style={[styles.monthYearLabel, { color: theme.colors.textSecondary }]}>
              {t('review.detectedYear')}
            </Text>
            <TextInput
              style={[styles.monthYearInput, {
                color: theme.colors.textPrimary,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.warmWhite,
              }]}
              value={String(editYear || '')}
              onChangeText={(v) => setEditYear(parseInt(v, 10) || null)}
              keyboardType="number-pad"
              maxLength={4}
            />
          </View>
          <View style={styles.monthYearField}>
            <Text style={[styles.monthYearLabel, { color: theme.colors.textSecondary }]}>
              {t('review.detectedMonth')}
            </Text>
            <TextInput
              style={[styles.monthYearInput, {
                color: theme.colors.textPrimary,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.warmWhite,
              }]}
              value={String(editMonth || '')}
              onChangeText={(v) => {
                const num = parseInt(v, 10);
                if (!v) setEditMonth(null);
                else if (num >= 1 && num <= 12) setEditMonth(num);
              }}
              keyboardType="number-pad"
              maxLength={2}
            />
          </View>
          <Text style={[styles.personNameLabel, { color: theme.colors.primary }]}>
            {selectedRow.name || '?'}
          </Text>
        </View>

        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 100 }}>
          {/* Date strip — horizontal scroll with image reference */}
          <View style={styles.dateStripSection}>
            <Text style={[styles.sectionTitle, { color: theme.colors.textPrimary }]}>
              {t('review.myScheduleTitle')}
            </Text>
            <Text style={[styles.sectionHint, { color: theme.colors.textSecondary }]}>
              {t('review.tapDateToEdit')}
            </Text>

            {/* Image strip — independent area with gesture support */}
            {imageDims && params.imageUrl && selectedPersonIndex !== null && !imageLoadFailed && (
              <View style={styles.imageStripContainer}>
                <View style={styles.imageStripHeader}>
                  <Text style={[styles.imageStripLabel, { color: theme.colors.textMuted }]}>
                    {t('review.originalReference')}
                  </Text>
                  <TouchableOpacity onPress={resetTransform}>
                    <Text style={[styles.imageStripResetLabel, { color: theme.colors.primary }]}>
                      {t('review.doubleTapToReset')}
                    </Text>
                  </TouchableOpacity>
                </View>
                <View style={styles.guideContrastRow}>
                  <Text style={[styles.sectionHint, { color: theme.colors.textSecondary }]}>
                    {t('review.guideContrastLabel')}
                  </Text>
                  <View style={styles.guideContrastButtons}>
                    <TouchableOpacity
                      onPress={() => setGuideContrastMode("low")}
                      style={[
                        styles.guideContrastBtn,
                        {
                          backgroundColor:
                            guideContrastMode === "low" ? theme.colors.primary : 'transparent',
                          borderColor:
                            guideContrastMode === "low" ? theme.colors.primary : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.guideContrastBtnText,
                          { color: guideContrastMode === "low" ? "#FFFFFF" : theme.colors.textSecondary },
                        ]}
                      >
                        {t('review.guideContrastLower')}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={() => setGuideContrastMode("normal")}
                      style={[
                        styles.guideContrastBtn,
                        {
                          backgroundColor:
                            guideContrastMode === "normal" ? theme.colors.primary : 'transparent',
                          borderColor:
                            guideContrastMode === "normal" ? theme.colors.primary : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.guideContrastBtnText,
                          {
                            color:
                              guideContrastMode === "normal" ? "#FFFFFF" : theme.colors.textSecondary,
                          },
                        ]}
                      >
                        {t('review.guideContrastNormal')}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={() => setGuideContrastMode("high")}
                      style={[
                        styles.guideContrastBtn,
                        {
                          backgroundColor:
                            guideContrastMode === "high" ? theme.colors.primary : 'transparent',
                          borderColor:
                            guideContrastMode === "high" ? theme.colors.primary : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.guideContrastBtnText,
                          {
                            color:
                              guideContrastMode === "high" ? "#FFFFFF" : theme.colors.textSecondary,
                          },
                        ]}
                      >
                        {t('review.guideContrastHigher')}
                      </Text>
                    </TouchableOpacity>
                  </View>
                </View>
                <View style={[styles.imageStripCrop, {
                  height: IMAGE_STRIP_HEIGHT,
                  borderColor: theme.colors.primary,
                }]}>
                  <GestureDetector gesture={composedGesture}>
                    <Animated.Image
                      source={{ uri: params.imageUrl }}
                      style={[
                        {
                          width: imageBaseWidth,
                          height: imageBaseHeight,
                          position: 'absolute',
                          left: 0,
                          top: 0,
                          transformOrigin: 'top left',
                        },
                        animatedImageStyle,
                      ]}
                      onError={() => setImageLoadFailed(true)}
                    />
                  </GestureDetector>

                  {/* Alignment guides drawn over the photo. Two-finger pan
                      still moves the image; single-finger dragging the band
                      moves only the guide so it does not have to sit in the
                      middle while reading. */}
                  <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
                    <GestureDetector gesture={rowGuideGesture}>
                      <Animated.View
                        style={[
                          styles.rowGuideBand,
                          {
                            height: rowGuideHeight,
                            borderColor: guideContrastStyle.lineColor,
                            backgroundColor: guideContrastStyle.bandColor,
                          },
                          animatedRowGuideStyle,
                        ]}
                      >
                        <View style={[styles.rowGuideTag, { backgroundColor: guideContrastStyle.tagBg }]}>
                          <Text style={[styles.rowGuideTagText, { color: guideContrastStyle.tagText }]} numberOfLines={1}>
                            {selectedRow.name || t('review.alignRowTag')}
                          </Text>
                        </View>
                        <View style={[styles.rowGuideHandle, { backgroundColor: guideContrastStyle.handleBg }]}>
                          <Ionicons name="reorder-two" size={18} color="#FFFFFF" />
                        </View>
                      </Animated.View>
                    </GestureDetector>
                    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
                      <View style={[styles.colGuideLine, { backgroundColor: guideContrastStyle.lineColor }]} />
                    </View>
                  </View>
                </View>
              </View>
            )}

            {/* Date cells — horizontal ScrollView, synced to the image
                strip above so scrolling right keeps the reference photo
                aligned with whichever dates are on screen. The centered
                vertical marker mirrors the image's column guide so the two
                strips read as one aligned view. */}
            <View style={styles.dateStripWrap}>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.dateStrip}
                onScroll={handleDateStripScroll}
                scrollEventThrottle={16}
              >
                <View>
                  <View style={{ flexDirection: 'row', gap: 6 }}>
                    {Array.from({ length: daysInMonth }, (_, i) => i + 1).map((day) => {
                      const shift = shiftMap.get(day);
                      const bgColor = shift
                        ? getConfidenceColor(shift.confidence) + '20'
                        : 'transparent';
                      const weekday = getWeekdayLabel(year, month, day, i18n.language);

                      return (
                        <TouchableOpacity
                          key={day}
                          style={[styles.dateCell, {
                            backgroundColor: bgColor,
                            borderColor: shift ? getConfidenceColor(shift.confidence) + '40' : theme.colors.border,
                          }]}
                          onPress={() => handleCellPress(day, shift?.code || '')}
                        >
                          <Text style={[styles.dateCellDay, { color: theme.colors.textSecondary }]}>
                            {day}
                          </Text>
                          <Text style={[styles.dateCellWeekday, { color: theme.colors.textMuted }]}>
                            {weekday}
                          </Text>
                          <Text style={[styles.dateCellCode, {
                            color: shift ? getConfidenceColor(shift.confidence) : theme.colors.textMuted,
                          }]}>
                            {shift?.code || '·'}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                </View>
              </ScrollView>
              {imageDims && params.imageUrl && !imageLoadFailed && (
                <View
                  pointerEvents="none"
                  style={[styles.dateStripMarker, { backgroundColor: guideContrastStyle.markerColor }]}
                />
              )}
            </View>
          </View>

          {/* Code confirmation list */}
          <View style={styles.codeListSection}>
            <Text style={[styles.sectionTitle, { color: theme.colors.textPrimary }]}>
              {t('review.codeConfirmTitle')}
            </Text>
            {renderCodeList(myUniqueCodes)}
          </View>
        </ScrollView>

        {/* Bottom nav */}
        <View style={[styles.bottomNav, { borderTopColor: theme.colors.border, backgroundColor: theme.colors.warmWhite }]}>
          <Button
            title={t('review.back')}
            onPress={() => setStep(1)}
            variant="ghost"
            style={{ flex: 1 }}
          />
          <Button
            title={t('review.next')}
            onPress={goToStep3}
            disabled={!allMyCodesHandled}
            style={{ flex: 2 }}
          />
        </View>
      </View>
    );
  };

  // =====================================================
  // STEP 3: Other People's Codes
  // =====================================================
  const renderStep3 = () => {
    const allOtherHandled = otherUniqueCodes.every(
      (code) => !codeNeedsConfirmation(code) || sessionIgnoredCodes.has(code)
    );

    return (
      <View style={{ flex: 1 }}>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 100 }}>
          <Text style={[styles.stepTitle, { color: theme.colors.textPrimary }]}>
            {t('review.otherCodesTitle')}
          </Text>
          <Text style={[styles.stepHint, { color: theme.colors.textSecondary, marginBottom: 16 }]}>
            {t('review.otherCodesHint')}
          </Text>

          {otherUniqueCodes.length === 0 ? (
            <View style={styles.emptyState}>
              <Ionicons name="checkmark-circle" size={48} color={theme.colors.success} />
              <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
                {t('review.noOtherCodes')}
              </Text>
            </View>
          ) : (
            renderCodeList(otherUniqueCodes)
          )}
        </ScrollView>

        {/* Bottom nav */}
        <View style={[styles.bottomNav, { borderTopColor: theme.colors.border, backgroundColor: theme.colors.warmWhite }]}>
          <Button
            title={t('review.back')}
            onPress={() => setStep(2)}
            variant="ghost"
            style={{ flex: 1 }}
          />
          <Button
            title={t('review.next')}
            onPress={() => setStep(4)}
            disabled={!allOtherHandled}
            style={{ flex: 2 }}
          />
        </View>
      </View>
    );
  };

  // =====================================================
  // STEP 4: Coworker Import + Confirm & Save
  // =====================================================
  const renderStep4 = () => (
    <View style={styles.confirmContainer}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 100 }}>
        {/* Summary card */}
        <Card style={styles.summaryCard}>
          <Ionicons name="document-text-outline" size={40} color={theme.colors.primary} style={{ alignSelf: 'center', marginBottom: 16 }} />

          <Text style={[styles.summaryTitle, { color: theme.colors.textPrimary }]}>
            {t('review.confirmTitle')}
          </Text>

          {!isGuest && (
            <Text style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 19, marginBottom: 12 }}>
              {scheduleGroupId === undefined ? t('review.visibilityUnavailable') : visibilityNotice}
            </Text>
          )}

          {summary.personName ? (
            <View style={[styles.summaryRow, { borderColor: theme.colors.border }]}>
              <Ionicons name="person" size={16} color={theme.colors.primary} />
              <Text style={[styles.summaryLabel, { color: theme.colors.textSecondary }]}>
                {t('review.summaryPerson')}
              </Text>
              <Text style={[styles.summaryValue, { color: theme.colors.textPrimary }]}>
                {summary.personName}
              </Text>
            </View>
          ) : null}

          <View style={[styles.summaryRow, { borderColor: theme.colors.border }]}>
            <Ionicons name="calendar" size={16} color={theme.colors.primary} />
            <Text style={[styles.summaryLabel, { color: theme.colors.textSecondary }]}>
              {t('review.summaryMonth')}
            </Text>
            <Text style={[styles.summaryValue, { color: theme.colors.textPrimary }]}>
              {monthName}
            </Text>
          </View>

          <View style={[styles.summaryRow, { borderColor: theme.colors.border }]}>
            <Ionicons name="layers" size={16} color={theme.colors.primary} />
            <Text style={[styles.summaryLabel, { color: theme.colors.textSecondary }]}>
              {t('review.summaryShifts', { count: summary.shiftCount })}
            </Text>
          </View>

          <View style={[styles.summaryRow, { borderColor: theme.colors.border, borderBottomWidth: 0 }]}>
            <Ionicons name="checkmark-done" size={16} color={theme.colors.success} />
            <Text style={[styles.summaryLabel, { color: theme.colors.textSecondary }]}>
              {t('review.summaryCodesConfirmed', { count: summary.codesConfirmed })}
            </Text>
          </View>
        </Card>

        {/* Coworker import section */}
        {hasCoworkers && (
          <View style={{ marginTop: 24 }}>
            <Text style={[styles.sectionTitle, { color: theme.colors.textPrimary }]}>
              {t('review.coworkerSelectionTitle')}
            </Text>
            <Text style={[styles.stepHint, { color: theme.colors.textSecondary, marginBottom: 12 }]}>
              {t('review.coworkerSelectionHint')}
            </Text>

            {/* Self row — always imported */}
            <View style={[styles.coworkerRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.success + '08' }]}>
              <TouchableOpacity
                onPress={() => setShowColorPickerForRow(-1)}
                style={[styles.colorCircle, { backgroundColor: selfColor }]}
              />
              <View style={{ flex: 1 }}>
                <Text style={[styles.coworkerName, { color: theme.colors.textPrimary }]}>
                  {ocrData?.rows[selectedPersonIndex!]?.name || '?'}
                </Text>
                <Text style={[styles.coworkerHint, { color: theme.colors.success }]}>
                  {selfAssignedUser && selfAssignedUser !== user?.id
                    ? t('review.assignedTo', {
                        name: members.find((m) => m.user_id === selfAssignedUser)?.display_name
                          || t('review.assignMember'),
                      })
                    : t('review.yourRow')}
                </Text>
              </View>
              {/* Tag this row to a different group member, e.g. when
                  uploading the wife's schedule under your own account.
                  Hidden in single-member groups (no one to tag). */}
              {members.length > 1 && (
                <TouchableOpacity
                  style={[styles.assignButton, { borderColor: theme.colors.border }]}
                  onPress={() => setShowSelfPicker(true)}
                >
                  <Ionicons name="person-circle-outline" size={16} color={theme.colors.primary} />
                </TouchableOpacity>
              )}
              <Text style={[styles.coworkerShiftCount, { color: theme.colors.textSecondary }]}>
                {selectedRow?.shifts.length ?? 0}
              </Text>
            </View>

            {/* Coworker rows */}
            {ocrData?.rows.map((row, idx) => {
              if (idx === selectedPersonIndex) return null;
              const isSelected = selectedCoworkers.get(idx) ?? false;
              const color = coworkerColors.get(idx) || PERSON_COLOR_HEX[0];
              const assignedUid = coworkerAssignedUser.get(idx);
              const assignedMember = assignedUid ? members.find((m) => m.user_id === assignedUid) : null;
              return (
                <View key={idx} style={[styles.coworkerRow, { borderColor: theme.colors.border, opacity: isSelected ? 1 : 0.5 }]}>
                  <TouchableOpacity
                    onPress={() => { if (isSelected) setShowColorPickerForRow(idx); }}
                    style={[styles.colorCircle, { backgroundColor: color }]}
                  />
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.coworkerName, { color: theme.colors.textPrimary }]}>
                      {row.name || `Person ${idx + 1}`}
                    </Text>
                    <Text style={[styles.coworkerHint, { color: theme.colors.textSecondary }]}>
                      {assignedMember
                        ? t('review.assignedTo', { name: assignedMember.display_name || '?' })
                        : t('review.shiftsCount', { count: row.shifts.length })}
                    </Text>
                  </View>
                  {/* Per-row "this is <member>" tag picker. Only meaningful
                      when the row is selected, since unselected rows don't
                      get imported at all. */}
                  {isSelected && members.length > 1 && (
                    <TouchableOpacity
                      style={[styles.assignButton, { borderColor: theme.colors.border }]}
                      onPress={() => setMemberPickerForRow(idx)}
                    >
                      <Ionicons
                        name={assignedMember ? 'person-circle' : 'person-circle-outline'}
                        size={16}
                        color={assignedMember ? theme.colors.primary : theme.colors.textSecondary}
                      />
                    </TouchableOpacity>
                  )}
                  <Switch
                    value={isSelected}
                    onValueChange={(val) => {
                      setSelectedCoworkers((prev) => {
                        const next = new Map(prev);
                        next.set(idx, val);
                        return next;
                      });
                      if (!val) {
                        setCoworkerAssignedUser((prev) => {
                          const next = new Map(prev);
                          next.delete(idx);
                          return next;
                        });
                      }
                    }}
                    trackColor={{ false: theme.colors.border, true: theme.colors.primary + '60' }}
                    thumbColor={isSelected ? theme.colors.primary : theme.colors.textMuted}
                  />
                </View>
              );
            })}

            {selectedCoworkerCount > 0 && (
              <Text style={[styles.coworkerSummary, { color: theme.colors.textSecondary }]}>
                {t('review.summaryCoworkers', { count: selectedCoworkerCount })}
              </Text>
            )}
          </View>
        )}
      </ScrollView>

      {/* Bottom nav */}
      <View style={[styles.bottomNav, { borderTopColor: theme.colors.border, backgroundColor: theme.colors.warmWhite }]}>
        <Button
          title={t('review.back')}
          onPress={() => {
            if (otherCodesNeedingConfirmation.length > 0 || otherUniqueCodes.length > 0) {
              setStep(3);
            } else {
              setStep(2);
            }
          }}
          variant="ghost"
          style={{ flex: 1 }}
        />
        <Button
          title={saving ? t('review.saving') : t('review.confirmAndSave')}
          onPress={handleConfirmAndSave}
          loading={saving}
          disabled={saving}
          style={{ flex: 2 }}
        />
      </View>
    </View>
  );

  // =====================================================
  // Main render
  // =====================================================
  const stepLabels = [t('review.stepPerson'), t('review.stepSchedule'), t('review.stepOther'), t('review.stepSave')];

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.colors.warmWhite }]}>
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backButton}>
          <Ionicons name="arrow-back" size={24} color={theme.colors.textPrimary} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: theme.colors.textPrimary }]}>
          {t('review.title')}
        </Text>
        <Text style={[styles.headerSubtitle, { color: theme.colors.textSecondary }]}>
          {monthName}
        </Text>
        <TouchableOpacity
          onPress={() => {
            // Same rule as the settings support form: guests sign in first.
            if (isGuest || !user) {
              Alert.alert(t('reportProblem.title'), t('reportProblem.signIn'));
              return;
            }
            setShowReportProblem(true);
          }}
          style={styles.reportButton}
          accessibilityRole="button"
          accessibilityLabel={t('reportProblem.button')}
        >
          <Ionicons name="flag-outline" size={16} color={theme.colors.primary} />
          <Text style={[styles.reportButtonText, { color: theme.colors.primary }]}>
            {t('reportProblem.button')}
          </Text>
        </TouchableOpacity>
      </View>

      {/* Step indicator */}
      <View style={styles.stepIndicator}>
        {STEPS.map((s, i) => (
          <View key={s} style={styles.stepItem}>
            <View
              style={[
                styles.stepCircle,
                {
                  backgroundColor: step >= s ? theme.colors.primary : theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.stepNumber, { color: step >= s ? theme.colors.white : theme.colors.textMuted }]}>
                {s}
              </Text>
            </View>
            <Text
              style={[
                styles.stepLabel,
                {
                  color: step === s ? theme.colors.primary : theme.colors.textMuted,
                  fontWeight: step === s ? '600' : '400',
                },
              ]}
            >
              {stepLabels[i]}
            </Text>
            {i < STEPS.length - 1 && (
              <View style={[styles.stepLine, { backgroundColor: step > s ? theme.colors.primary : theme.colors.border }]} />
            )}
          </View>
        ))}
      </View>

      {!!user && !isGuest && (
        <ImportProblemReportModal
          visible={showReportProblem}
          onClose={() => setShowReportProblem(false)}
          userId={user.id}
          scheduleId={params.scheduleId}
          rosterImageUri={params.imageUrl}
          rowNames={(ocrData?.rows ?? []).map((row) => row.name ?? '').filter(Boolean)}
        />
      )}

      {/* Step content */}
      {step === 1 && renderStep1()}
      {step === 2 && renderStep2()}
      {step === 3 && renderStep3()}
      {step === 4 && renderStep4()}

      {/* Color Picker Modal */}
      {/* Member picker for tagging a row to "this is <member>" */}
      <Modal
        visible={memberPickerForRow !== null || showSelfPicker}
        transparent
        animationType="fade"
      >
        <TouchableOpacity
          style={styles.modalOverlay}
          activeOpacity={1}
          onPress={() => {
            setMemberPickerForRow(null);
            setShowSelfPicker(false);
          }}
        >
          <TouchableOpacity
            activeOpacity={1}
            style={[styles.modalContent, { backgroundColor: theme.colors.cardBackground }]}
          >
            <Text style={[styles.modalTitle, { color: theme.colors.textPrimary }]}>
              {t('review.assignMember')}
            </Text>
            <Text style={[styles.stepHint, { color: theme.colors.textSecondary, marginBottom: 12 }]}>
              {t('review.assignMemberHint')}
            </Text>
            <ScrollView style={{ maxHeight: 300, alignSelf: 'stretch' }}>
              {/* Clear option */}
              <TouchableOpacity
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  paddingVertical: 12,
                  paddingHorizontal: 12,
                  borderRadius: 10,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: theme.colors.border,
                  marginBottom: 8,
                }}
                onPress={() => {
                  if (showSelfPicker) {
                    setSelfAssignedUser(null);
                    setShowSelfPicker(false);
                  } else if (memberPickerForRow !== null) {
                    setCoworkerAssignedUser((prev) => {
                      const next = new Map(prev);
                      next.delete(memberPickerForRow);
                      return next;
                    });
                    setMemberPickerForRow(null);
                  }
                }}
              >
                <Ionicons name="close-circle-outline" size={20} color={theme.colors.textSecondary} style={{ marginRight: 12 }} />
                <Text style={{ color: theme.colors.textSecondary, fontSize: 15 }}>
                  {t('review.assignNone')}
                </Text>
              </TouchableOpacity>
              {members.map((m) => (
                <TouchableOpacity
                  key={m.user_id}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    paddingVertical: 12,
                    paddingHorizontal: 12,
                    borderRadius: 10,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.colors.border,
                    marginBottom: 8,
                  }}
                  onPress={() => {
                    if (showSelfPicker) {
                      setSelfAssignedUser(m.user_id);
                      setShowSelfPicker(false);
                    } else if (memberPickerForRow !== null) {
                      setCoworkerAssignedUser((prev) => {
                        const next = new Map(prev);
                        next.set(memberPickerForRow, m.user_id);
                        return next;
                      });
                      setMemberPickerForRow(null);
                    }
                  }}
                >
                  <Ionicons name="person-circle-outline" size={20} color={theme.colors.primary} style={{ marginRight: 12 }} />
                  <Text style={{ color: theme.colors.textPrimary, fontSize: 15, flex: 1 }}>
                    {m.display_name || m.nickname || '?'}
                    {m.user_id === user?.id ? ` ${t('settings.you')}` : ''}
                  </Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>

      <Modal visible={showColorPickerForRow !== null} transparent animationType="fade">
        <TouchableOpacity style={styles.modalOverlay} activeOpacity={1} onPress={() => setShowColorPickerForRow(null)}>
          <TouchableOpacity activeOpacity={1} style={[styles.modalContent, { backgroundColor: theme.colors.cardBackground }]}>
            <Text style={[styles.modalTitle, { color: theme.colors.textPrimary }]}>
              {t('calendar.chooseColor')}
            </Text>
            <View style={styles.colorGrid}>
              {PERSON_COLOR_HEX.map((color) => {
                const isCurrent = showColorPickerForRow === -1
                  ? selfColor === color
                  : coworkerColors.get(showColorPickerForRow!) === color;
                return (
                  <TouchableOpacity
                    key={color}
                    onPress={() => {
                      if (showColorPickerForRow === -1) {
                        setSelfColor(color);
                      } else {
                        setCoworkerColors((prev) => {
                          const next = new Map(prev);
                          next.set(showColorPickerForRow!, color);
                          return next;
                        });
                      }
                      setShowColorPickerForRow(null);
                    }}
                    style={[
                      styles.colorOption,
                      { backgroundColor: color },
                      isCurrent && { borderWidth: 3, borderColor: theme.colors.textPrimary },
                    ]}
                  >
                    {isCurrent && <Ionicons name="checkmark" size={18} color="#fff" />}
                  </TouchableOpacity>
                );
              })}
            </View>
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>

      {/* Edit Cell Modal */}
      <Modal visible={!!editingCell} transparent animationType="fade">
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.modalOverlay}
        >
          <TouchableOpacity style={styles.modalOverlay} activeOpacity={1} onPress={() => setEditingCell(null)}>
            <TouchableOpacity activeOpacity={1} style={[styles.modalContent, { backgroundColor: theme.colors.cardBackground }]}>
              <Text style={[styles.modalTitle, { color: theme.colors.textPrimary }]}>
                {t('review.editDay', { day: editingCell?.date })}
              </Text>
              {!showOtherCodeInput ? (
                <>
                  <View style={styles.cellCodeGrid}>
                    {cellCodeCandidates.map((code) => {
                      const selected = editCode === code;
                      return (
                        <TouchableOpacity
                          key={code}
                          style={[
                            styles.cellCodeChip,
                            {
                              borderColor: selected ? theme.colors.primary : theme.colors.border,
                              backgroundColor: selected ? theme.colors.primary + '18' : 'transparent',
                            },
                          ]}
                          onPress={() => setEditCode(code)}
                        >
                          <Text
                            style={[
                              styles.cellCodeChipText,
                              { color: selected ? theme.colors.primary : theme.colors.textPrimary },
                            ]}
                          >
                            {code}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                    <TouchableOpacity
                      style={[styles.cellCodeChip, { borderColor: theme.colors.border, borderStyle: 'dashed' }]}
                      onPress={() => { setEditCode(''); setShowOtherCodeInput(true); }}
                    >
                      <Text style={[styles.cellCodeChipText, { color: theme.colors.textSecondary }]}>
                        {t('review.otherCode')}
                      </Text>
                    </TouchableOpacity>
                  </View>
                </>
              ) : (
                <>
                  <TextInput
                    style={[styles.modalInput, {
                      color: theme.colors.textPrimary,
                      borderColor: theme.colors.primary,
                      backgroundColor: theme.colors.warmWhite,
                    }]}
                    value={editCode}
                    onChangeText={setEditCode}
                    autoFocus
                    placeholder={t('review.shiftCodePlaceholder')}
                    placeholderTextColor={theme.colors.textMuted}
                    returnKeyType="done"
                    onSubmitEditing={handleCellSave}
                  />
                  {cellCodeCandidates.length > 0 && (
                    <TouchableOpacity onPress={() => setShowOtherCodeInput(false)} style={{ marginBottom: 4 }}>
                      <Text style={{ color: theme.colors.primary, fontSize: 13 }}>
                        {t('review.backToCodeList')}
                      </Text>
                    </TouchableOpacity>
                  )}
                </>
              )}
              <View style={styles.modalActions}>
                <Button title={t('review.remove')} onPress={handleDeleteCell} variant="ghost" style={{ flex: 1 }} />
                <Button title={t('common.save')} onPress={handleCellSave} style={{ flex: 1 }} />
              </View>
            </TouchableOpacity>
          </TouchableOpacity>
        </KeyboardAvoidingView>
      </Modal>

      {/* Code Definition Modal */}
      <Modal visible={!!expandedCode} transparent animationType="fade">
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.modalOverlay}
        >
          <TouchableOpacity
            style={styles.modalOverlay}
            activeOpacity={1}
            onPress={() => { if (!savingCode) setExpandedCode(null); }}
          >
            <TouchableOpacity activeOpacity={1} style={[styles.codeDefModalContent, { backgroundColor: theme.colors.cardBackground }]}>
              {/* Modal header with code badge */}
              <View style={styles.codeDefHeader}>
                <View style={[styles.codeBadge, { backgroundColor: theme.colors.primary + '18' }]}>
                  <Text style={[styles.codeBadgeText, { color: theme.colors.primary }]}>{expandedCode}</Text>
                </View>
                <Text style={[styles.modalTitle, { color: theme.colors.textPrimary, marginBottom: 0, flex: 1 }]}>
                  {t('shifts.whatDoesMean', { code: expandedCode })}
                </Text>
              </View>

              {/* Quick fill chips */}
              <View style={styles.quickFillSection}>
                <Text style={[styles.quickFillLabel, { color: theme.colors.textSecondary }]}>
                  {t('review.quickFill')}
                </Text>
                <View style={styles.quickFillRow}>
                  {[
                    { label: t('review.dayOff'), meaning: t('review.dayOff'), dayOff: true, start: '', end: '' },
                    { label: t('review.morning'), meaning: t('review.morning'), dayOff: false, start: '06:00', end: '14:00' },
                    { label: t('review.afternoon'), meaning: t('review.afternoon'), dayOff: false, start: '14:00', end: '22:00' },
                    { label: t('review.night'), meaning: t('review.night'), dayOff: false, start: '22:00', end: '06:00' },
                  ].map((preset) => (
                    <TouchableOpacity
                      key={preset.label}
                      style={[styles.quickFillChip, { borderColor: theme.colors.primary + '40' }]}
                      onPress={() => {
                        setDefMeaning(preset.meaning);
                        setDefIsDayOff(preset.dayOff);
                        setDefStartTime(preset.start);
                        setDefEndTime(preset.end);
                      }}
                    >
                      <Text style={[styles.quickFillChipText, { color: theme.colors.primary }]}>{preset.label}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>

              {/* Meaning input */}
              <TextInput
                style={[styles.codeDefInput, {
                  color: theme.colors.textPrimary,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.warmWhite,
                }]}
                value={defMeaning}
                onChangeText={setDefMeaning}
                placeholder={t('shifts.meaningPlaceholder')}
                placeholderTextColor={theme.colors.textMuted}
                autoFocus
              />

              {/* Day off toggle */}
              <TouchableOpacity
                style={styles.dayOffToggle}
                onPress={() => setDefIsDayOff(!defIsDayOff)}
              >
                <View style={[styles.checkbox, {
                  borderColor: defIsDayOff ? theme.colors.primary : theme.colors.border,
                  backgroundColor: defIsDayOff ? theme.colors.primary : 'transparent',
                }]}>
                  {defIsDayOff && <Ionicons name="checkmark" size={14} color="#fff" />}
                </View>
                <Text style={[styles.dayOffText, { color: theme.colors.textPrimary }]}>
                  {t('shifts.thisIsDayOff')}
                </Text>
              </TouchableOpacity>

              {/* Time inputs (hidden when day off) */}
              {!defIsDayOff && (
                <View style={styles.codeDefTimeRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.codeDefTimeLabel, { color: theme.colors.textSecondary }]}>
                      {t('shifts.startTime')}
                    </Text>
                    <TimePickerInput
                      value={defStartTime}
                      onChange={setDefStartTime}
                      placeholder={t('shifts.startTimePlaceholder')}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.codeDefTimeLabel, { color: theme.colors.textSecondary }]}>
                      {t('shifts.endTime')}
                    </Text>
                    <TimePickerInput
                      value={defEndTime}
                      onChange={setDefEndTime}
                      placeholder={t('shifts.endTimePlaceholder')}
                    />
                  </View>
                </View>
              )}

              {/* Action buttons */}
              <View style={styles.modalActions}>
                <Button
                  title={t('review.ignore')}
                  onPress={() => {
                    if (expandedCode) {
                      setSessionIgnoredCodes((prev) => new Set(prev).add(expandedCode));
                    }
                    setExpandedCode(null);
                  }}
                  variant="ghost"
                  style={{ flex: 1 }}
                  disabled={savingCode}
                />
                <Button
                  title={savingCode ? t('review.saving') : t('review.confirm')}
                  onPress={() => { if (expandedCode) handleConfirmCode(expandedCode); }}
                  style={{ flex: 2 }}
                  loading={savingCode}
                  disabled={savingCode}
                />
              </View>
            </TouchableOpacity>
          </TouchableOpacity>
        </KeyboardAvoidingView>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 12,
  },
  backButton: {
    width: 40,
    height: 40,
    justifyContent: 'center',
    alignItems: 'center',
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: '600',
    flex: 1,
  },
  headerSubtitle: {
    fontSize: 13,
  },
  reportButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 6,
    minHeight: 40,
  },
  reportButtonText: {
    fontSize: 13,
    fontWeight: '600',
  },
  // Step indicator
  stepIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 4,
  },
  stepItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  stepCircle: {
    width: 24,
    height: 24,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  stepNumber: {
    fontSize: 12,
    fontWeight: '700',
  },
  stepLabel: {
    fontSize: 11,
  },
  stepLine: {
    width: 16,
    height: 2,
    borderRadius: 1,
    marginHorizontal: 2,
  },
  // Step content header
  stepContentHeader: {
    padding: 16,
    paddingBottom: 8,
  },
  stepTitle: {
    fontSize: 22,
    fontWeight: '700',
    marginBottom: 4,
  },
  stepHint: {
    fontSize: 14,
  },
  // Step 1: Person cards
  personCard: {
    marginBottom: 0,
  },
  personCardInner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  personAvatar: {
    width: 48,
    height: 48,
    borderRadius: 24,
    justifyContent: 'center',
    alignItems: 'center',
  },
  personAvatarText: {
    fontSize: 20,
    fontWeight: '600',
  },
  personCardName: {
    fontSize: 17,
    fontWeight: '600',
  },
  personShiftCount: {
    fontSize: 13,
    marginTop: 2,
  },
  selectMeChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 16,
    borderWidth: 1,
  },
  selectMeText: {
    fontSize: 12,
    fontWeight: '600',
  },
  reanalyzeSection: {
    alignItems: 'center',
    paddingTop: 16,
    paddingBottom: 24,
    gap: 8,
  },
  reanalyzeHint: {
    fontSize: 13,
  },
  reanalyzeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 14,
    paddingHorizontal: 24,
    borderRadius: 12,
    borderWidth: 1.5,
    minWidth: 200,
  },
  reanalyzeBtnText: {
    fontSize: 16,
    fontWeight: '700',
  },
  // Step 2: Month/Year row
  monthYearRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 12,
    borderBottomWidth: 1,
  },
  monthYearField: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  monthYearLabel: {
    fontSize: 12,
  },
  monthYearInput: {
    fontSize: 14,
    fontWeight: '600',
    borderWidth: 1,
    borderRadius: 6,
    paddingVertical: 4,
    paddingHorizontal: 8,
    minWidth: 50,
    textAlign: 'center',
  },
  personNameLabel: {
    fontSize: 14,
    fontWeight: '600',
    marginLeft: 'auto',
  },
  // Date strip
  dateStripSection: {
    padding: 16,
    paddingBottom: 8,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 4,
  },
  sectionHint: {
    fontSize: 12,
    marginBottom: 10,
  },
  dateStrip: {
    paddingVertical: 4,
  },
  imageStripContainer: {
    marginBottom: 10,
  },
  imageStripHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  imageStripLabel: {
    fontSize: 10,
    letterSpacing: 0.3,
  },
  imageStripResetLabel: {
    fontSize: 10,
    fontWeight: '600',
  },
  imageStripCrop: {
    overflow: 'hidden',
    borderRadius: 8,
    borderWidth: 3,
    position: 'relative',
  },
  rowGuideBand: {
    position: 'absolute',
    left: 0,
    right: 0,
    borderTopWidth: 2,
    borderBottomWidth: 2,
    borderStyle: 'dashed',
    justifyContent: 'flex-start',
  },
  rowGuideTag: {
    alignSelf: 'flex-start',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderBottomRightRadius: 8,
    maxWidth: 160,
  },
  rowGuideTagText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
  },
  rowGuideHandle: {
    position: 'absolute',
    right: 8,
    top: '50%',
    width: 28,
    height: 28,
    marginTop: -14,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  guideContrastRow: {
    gap: 8,
    paddingHorizontal: 16,
  },
  guideContrastButtons: {
    flexDirection: 'row',
    gap: 6,
  },
  guideContrastBtn: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: 1,
  },
  guideContrastBtnText: {
    fontSize: 11,
    fontWeight: '700',
  },
  colGuideLine: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: '50%',
    width: 2,
    marginLeft: -1,
  },
  dateStripWrap: {
    position: 'relative',
  },
  dateStripMarker: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: '50%',
    width: 2,
    marginLeft: -1,
  },
  dateCell: {
    width: 44,
    height: 64,
    borderRadius: 10,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 1,
  },
  dateCellDay: {
    fontSize: 11,
    fontWeight: '500',
  },
  dateCellWeekday: {
    fontSize: 9,
    fontWeight: '600',
  },
  dateCellCode: {
    fontSize: 14,
    fontWeight: '700',
  },
  // Code list
  codeListSection: {
    paddingHorizontal: 16,
    paddingTop: 8,
    gap: 8,
  },
  codeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    marginTop: 8,
    minHeight: 56,
  },
  codeRowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  quickDayOffBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
  },
  quickDayOffLabel: {
    fontSize: 12,
    fontWeight: '700',
  },
  codeRowIgnoreBtn: {
    padding: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  codeBadge: {
    minWidth: 40,
    height: 32,
    borderRadius: 8,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  codeBadgeText: {
    fontSize: 14,
    fontWeight: '800',
  },
  codeMeaning: {
    fontSize: 14,
    fontWeight: '500',
  },
  codeStatus: {
    fontSize: 11,
    marginTop: 1,
  },
  codeExpandedArea: {
    marginTop: 2,
    padding: 16,
    borderRadius: 10,
    borderWidth: 1,
    gap: 8,
  },
  dayOffToggle: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 6,
    borderWidth: 2,
    marginRight: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  dayOffText: {
    fontSize: 14,
  },
  quickFillSection: {
    marginTop: 4,
  },
  quickFillLabel: {
    fontSize: 12,
    marginBottom: 6,
  },
  quickFillRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  quickFillChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
    borderWidth: 1,
  },
  quickFillChipText: {
    fontSize: 12,
    fontWeight: '500',
  },
  // Step 3: Empty state
  emptyState: {
    alignItems: 'center',
    paddingVertical: 40,
    gap: 12,
  },
  emptyText: {
    fontSize: 15,
    textAlign: 'center',
  },
  // Step 4: Confirm
  confirmContainer: {
    flex: 1,
  },
  summaryCard: {
    padding: 24,
  },
  summaryTitle: {
    fontSize: 20,
    fontWeight: '700',
    textAlign: 'center',
    marginBottom: 20,
  },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  summaryLabel: {
    fontSize: 14,
    flex: 1,
  },
  summaryValue: {
    fontSize: 15,
    fontWeight: '600',
  },
  // Bottom nav
  bottomNav: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: 1,
  },
  // Modals
  modalOverlay: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.4)',
  },
  modalContent: {
    width: 280,
    borderRadius: 16,
    padding: 20,
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '600',
    marginBottom: 16,
    textAlign: 'center',
  },
  cellCodeGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 16,
  },
  cellCodeChip: {
    minWidth: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cellCodeChipText: {
    fontSize: 16,
    fontWeight: '600',
  },
  modalInput: {
    fontSize: 20,
    fontWeight: '700',
    textAlign: 'center',
    borderWidth: 2,
    borderRadius: 12,
    paddingVertical: 12,
    paddingHorizontal: 16,
    marginBottom: 16,
  },
  modalActions: {
    flexDirection: 'row',
    gap: 8,
  },
  // Step 3: Coworker rows
  coworkerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 8,
  },
  colorCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
  },
  coworkerName: {
    fontSize: 15,
    fontWeight: '600',
  },
  // Code Definition Modal
  codeDefModalContent: {
    width: 320,
    borderRadius: 16,
    padding: 20,
    gap: 14,
  },
  codeDefHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  codeDefInput: {
    fontSize: 16,
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 14,
  },
  codeDefTimeRow: {
    flexDirection: 'row',
    gap: 10,
  },
  codeDefTimeLabel: {
    fontSize: 12,
    marginBottom: 4,
  },
  coworkerHint: {
    fontSize: 12,
    marginTop: 1,
  },
  coworkerShiftCount: {
    fontSize: 13,
  },
  assignButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  coworkerSummary: {
    fontSize: 13,
    textAlign: 'center',
    marginTop: 8,
  },
  // Color picker
  colorGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    justifyContent: 'center',
    paddingVertical: 8,
  },
  colorOption: {
    width: 44,
    height: 44,
    borderRadius: 22,
    justifyContent: 'center',
    alignItems: 'center',
  },
});
